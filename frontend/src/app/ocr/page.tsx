'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowRight, ChevronDown, ChevronUp, Eye, Info } from 'lucide-react'
import OcrLanguagePicker from '@/components/ocr/OcrLanguagePicker'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { handoffResultFile } from '@/lib/chainHandoff'
import { outputFileName } from '@/lib/filenames'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY, MAX_FILE_SIZE_MB } from '@/lib/limits'
import { resolveReturnTool, type Tool } from '@/lib/tools'
import {
  CLEANUP_MODE_OPTIONS,
  ENHANCE_DPI_OPTIONS,
  OCR_MODE_OPTIONS,
  OCR_OUTPUT_FORMAT_OPTIONS,
  formatLanguageCodes,
  formatLanguageLabels,
  transitionOcrMode,
  transitionOcrPreprocess,
  useOcrLanguages,
  type EnhanceCleanupMode,
  type EnhanceDpi,
  type OcrMode,
  type OcrOutputFormat,
} from '@/lib/ocr'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'

type OcrArgs = {
  file: File
  language: string
  preprocess: boolean
  ocrMode: OcrMode
  autoRotate: boolean
  outputFormat: OcrOutputFormat
  cleanupMode: EnhanceCleanupMode
  deskew: boolean
  removeShadows: boolean
  onlyScannedPages: boolean
  dpi: EnhanceDpi
}

function buildOcrFormData({
  file,
  language,
  preprocess,
  ocrMode,
  autoRotate,
  outputFormat,
  cleanupMode,
  deskew,
  removeShadows,
  onlyScannedPages,
  dpi,
}: OcrArgs): FormData {
  return buildSingleFileFormData(file, {
    language,
    preprocess,
    ocr_mode: ocrMode,
    auto_rotate: autoRotate,
    output_format: outputFormat,
    mode: cleanupMode,
    deskew,
    remove_shadows: removeShadows,
    only_scanned_pages: onlyScannedPages,
    dpi,
  })
}

const ocrSubmitter = (args: OcrArgs) => submitJob('/api/v1/ocr', buildOcrFormData(args))

export default function OcrPage() {
  const router = useRouter()
  const { languages: availableLanguages, maxLanguages, loadedFromServer } = useOcrLanguages()
  const [file, setFile] = useState<File | null>(null)
  const [selectedLanguages, setSelectedLanguages] = useState<string[]>(['eng'])
  const [ocrMode, setOcrMode] = useState<OcrMode>('skip')
  const [outputFormat, setOutputFormat] = useState<OcrOutputFormat>('pdf')
  const [preprocess, setPreprocess] = useState(true)
  const [autoSwitchNotice, setAutoSwitchNotice] = useState<string | null>(null)
  const [scanOptionsOpen, setScanOptionsOpen] = useState(false)
  const [cleanupMode, setCleanupMode] = useState<EnhanceCleanupMode>('ocr_clean')
  const [autoRotate, setAutoRotate] = useState(false)
  const [deskew, setDeskew] = useState(true)
  const [removeShadows, setRemoveShadows] = useState(true)
  const [onlyScannedPages, setOnlyScannedPages] = useState(true)
  const [dpi, setDpi] = useState<EnhanceDpi>(300)
  const [returnTool, setReturnTool] = useState<Tool | null>(null)
  const [isReturning, setIsReturning] = useState(false)
  const [returnError, setReturnError] = useState<string | null>(null)

  const fileUrl = useObjectUrl(file)
  const job = useFileJob<OcrArgs>(ocrSubmitter)

  useEffect(() => {
    const syncReturnTo = () => {
      const raw = new URLSearchParams(window.location.search).get('returnTo')
      setReturnTool(resolveReturnTool(raw, '/ocr'))
    }
    syncReturnTo()
    window.addEventListener('popstate', syncReturnTo)
    return () => window.removeEventListener('popstate', syncReturnTo)
  }, [])

  const downloadFileName = outputFileName('ocr', file?.name)

  const languageCode = formatLanguageCodes(selectedLanguages)
  const commaLanguageLabels = formatLanguageLabels(selectedLanguages, availableLanguages, ', ')
  const plusLanguageLabels = formatLanguageLabels(selectedLanguages, availableLanguages, ' + ')
  const isTextOutput = outputFormat === 'txt'
  const activeOcrMode =
    OCR_MODE_OPTIONS.find((option) => option.value === ocrMode) ?? OCR_MODE_OPTIONS[0]

  const handleSubmit = async () => {
    if (!file || selectedLanguages.length === 0) return
    setReturnError(null)
    await job.submit({
      file,
      language: languageCode,
      preprocess,
      ocrMode,
      autoRotate,
      outputFormat,
      cleanupMode,
      deskew,
      removeShadows,
      onlyScannedPages,
      dpi,
    })
  }

  const handleReturnToTool = async () => {
    if (!returnTool || !job.resultBlob || isTextOutput) return
    setIsReturning(true)
    setReturnError(null)
    try {
      const handed = await handoffResultFile(
        returnTool.href,
        job.resultBlob,
        job.fileName ?? downloadFileName,
        (href) => router.push(href),
        downloadFileName,
      )
      if (!handed) {
        setReturnError(
          `This searchable PDF is too large for automatic handoff (${MAX_FILE_SIZE_MB} MB limit) — download it and open ${returnTool.name} manually.`,
        )
      }
    } catch {
      setReturnError(
        `Could not prepare this file for ${returnTool.name} — download it and open it there manually.`,
      )
    } finally {
      setIsReturning(false)
    }
  }

  const handleOcrModeChange = (nextMode: OcrMode) => {
    const next = transitionOcrMode({ ocrMode, preprocess }, nextMode)
    setOcrMode(next.ocrMode)
    setPreprocess(next.preprocess)
    setAutoSwitchNotice(next.notice)
  }

  const handlePreprocessChange = (nextPreprocess: boolean) => {
    const next = transitionOcrPreprocess({ ocrMode, preprocess }, nextPreprocess)
    setOcrMode(next.ocrMode)
    setPreprocess(next.preprocess)
    setAutoSwitchNotice(next.notice)
  }

  const handleRetry = () => {
    setReturnError(null)
    job.reset()
  }

  const handleReset = () => {
    setFile(null)
    setSelectedLanguages(['eng'])
    setOcrMode('skip')
    setOutputFormat('pdf')
    setPreprocess(true)
    setAutoSwitchNotice(null)
    setScanOptionsOpen(false)
    setCleanupMode('ocr_clean')
    setAutoRotate(false)
    setDeskew(true)
    setRemoveShadows(true)
    setOnlyScannedPages(true)
    setDpi(300)
    setReturnError(null)
    job.reset()
  }

  return (
    <ToolShell
        icon={<Eye className="h-5 w-5" />}
        title='OCR PDF'
        subtitle='Convert scanned PDFs into searchable documents or plain text across 25+ languages.'
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/ocr',
          buildFormData: (forFile) =>
            buildOcrFormData({
              file: forFile,
              language: languageCode || 'eng',
              preprocess,
              ocrMode,
              autoRotate,
              outputFormat,
              cleanupMode,
              deskew,
              removeShadows,
              onlyScannedPages,
              dpi,
            }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'ocr',
        }}
        onReset={handleReset}
        onRetry={handleRetry}
        fileMeta={`${preprocess ? 'Clean + ' : ''}${commaLanguageLabels || 'No language'}`}
        job={job}
        onSubmit={handleSubmit}
        submitLabel={isTextOutput ? 'Extract Text' : 'Make Searchable'}
        submitDisabled={selectedLanguages.length === 0}
        validationError={
          selectedLanguages.length === 0 ? 'Select at least one document language.' : null
        }
        dropzoneHint='OCR adds a searchable text layer or exports plain text from scanned pages.'
        busyMessage='Processing scanned layout... (this can take a few minutes for larger files)'
        doneTitle='OCR Finished!'
        doneBody={
          isTextOutput ? (
            'Your document text has been extracted as UTF-8 plain text. Click below to download.'
          ) : returnTool ? (
            <>
              {`Your document now has a copy-pasteable searchable text layer. Continue in ${returnTool.name} or download it below.`}
              {returnError ? (
                <span role="alert" className="mt-2 block text-xs font-medium text-danger">
                  {returnError}
                </span>
              ) : null}
            </>
          ) : (
            'Your document now has a copy-pasteable searchable text layer. Click below to download.'
          )
        }
        downloadLabel={isTextOutput ? 'Download Plain Text (.txt)' : 'Download Searchable PDF'}
        doneActions={
          returnTool && !isTextOutput && job.resultBlob ? (
            <button
              type="button"
              disabled={isReturning}
              onClick={() => void handleReturnToTool()}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent px-6 text-sm font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
            >
              <span>
                {isReturning ? `Opening ${returnTool.name}...` : `Continue in ${returnTool.name}`}
              </span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : undefined
        }
        enablePdfPreview={!isTextOutput}
        previewFileName={downloadFileName}
        errorTitle='OCR Failed'
        contextBanner={
          returnTool ? (
            <div className="w-full rounded-xl border border-card-border bg-surface px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-muted shadow-sm">
              <div className="flex items-center gap-2.5 min-w-0">
                <Info className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                <span>
                  Sent from {returnTool.name} to add a searchable text layer. Once OCR finishes, you
                  can continue directly in {returnTool.name}.
                </span>
              </div>
              <button
                type="button"
                onClick={handleReset}
                className="shrink-0 self-end sm:self-center font-medium text-accent-text hover:underline cursor-pointer"
              >
                Change file
              </button>
            </div>
          ) : null
        }
        settings={
          <div className='flex flex-col gap-4 min-w-0'>
            <div className='flex flex-col gap-1.5'>
              <label
                htmlFor='ocr-language-search'
                className='text-xs font-semibold uppercase tracking-wider text-muted'
              >
                01 — Document Language
              </label>
              <OcrLanguagePicker
                languages={availableLanguages}
                selected={selectedLanguages}
                onChange={setSelectedLanguages}
                maxLanguages={maxLanguages}
                inputId='ocr-language-search'
                ariaLabel='Document language'
                showServerCount={loadedFromServer}
              />
            </div>

            <div className='flex flex-col gap-1.5'>
              <span className='text-xs font-semibold uppercase tracking-wider text-muted'>
                OCR Mode
              </span>
              <div
                role='group'
                aria-label='OCR Mode'
                className='grid grid-cols-3 gap-1 rounded-lg border border-border bg-surface p-1'
              >
                {OCR_MODE_OPTIONS.map((option) => {
                  const active = ocrMode === option.value
                  return (
                    <button
                      key={option.value}
                      type='button'
                      aria-pressed={active}
                      onClick={() => handleOcrModeChange(option.value)}
                      className={`rounded-md px-2 py-1.5 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-ring ${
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
              <p className='text-[11px] leading-relaxed text-muted'>
                {activeOcrMode.description}
              </p>
            </div>

            <label className='flex items-start gap-2.5 cursor-pointer'>
              <input
                type='checkbox'
                aria-label='Auto-rotate pages'
                checked={autoRotate}
                onChange={(event) => setAutoRotate(event.target.checked)}
                className='mt-0.5 h-4 w-4 rounded accent-accent'
              />
              <span className='flex flex-col gap-0.5'>
                <span className='text-xs font-semibold text-foreground'>Auto-rotate pages</span>
                <span className='text-[11px] leading-relaxed text-muted'>
                  Detect and fix sideways or upside-down pages.
                </span>
              </span>
            </label>

            <div className='flex flex-col gap-1.5'>
              <span className='text-xs font-semibold uppercase tracking-wider text-muted'>
                Output Format
              </span>
              <div
                role='group'
                aria-label='Output Format'
                className='grid grid-cols-2 gap-1 rounded-lg border border-border bg-surface p-1'
              >
                {OCR_OUTPUT_FORMAT_OPTIONS.map((option) => {
                  const active = outputFormat === option.value
                  return (
                    <button
                      key={option.value}
                      type='button'
                      aria-pressed={active}
                      onClick={() => setOutputFormat(option.value)}
                      className={`rounded-md px-2 py-1.5 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-ring ${
                        active
                          ? 'border border-border bg-surface-2 font-semibold text-foreground'
                          : 'border border-transparent font-medium text-muted hover:text-foreground'
                      }`}
                    >
                      {option.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className='rounded-lg border border-border bg-surface p-3.5 space-y-3'>
              <div className='space-y-1.5'>
                <label className='flex items-center gap-2.5 cursor-pointer'>
                  <input
                    type='checkbox'
                    aria-label='Clean up scans before OCR'
                    checked={preprocess}
                    onChange={(event) => handlePreprocessChange(event.target.checked)}
                    className='h-4 w-4 rounded accent-accent'
                  />
                  <span className='inline-flex items-center gap-1.5 text-xs font-semibold text-foreground'>
                    Clean up scans before OCR
                    <span
                      role='img'
                      aria-label='Scan cleanup straightens crooked pages, removes phone-camera shadows, and leaves digital pages untouched. It changes scanned pages to clean grayscale, so turn it off if you need the original scan appearance.'
                      title='Straightens crooked pages, removes phone-camera shadows, and leaves digital pages untouched. It changes scanned pages to clean grayscale, so turn it off if you need the original scan appearance.'
                      className='inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-border text-[10px] font-bold text-muted'
                    >
                      ?
                    </span>
                  </span>
                </label>
                <LiveStatusRegion
                  visuallyHidden={!autoSwitchNotice}
                  message={autoSwitchNotice}
                  className={autoSwitchNotice ? 'pl-6 text-[11px] leading-relaxed text-muted' : undefined}
                />
              </div>

              <div className='border-t border-border pt-2.5'>
                <button
                  type='button'
                  aria-expanded={scanOptionsOpen}
                  aria-controls={scanOptionsOpen ? 'ocr-scan-cleanup-options' : undefined}
                  onClick={() => setScanOptionsOpen((prev) => !prev)}
                  className='flex w-full items-center justify-between text-xs font-medium text-foreground hover:text-accent focus:outline-none focus:ring-2 focus:ring-ring rounded'
                >
                  <span>Scan cleanup options</span>
                  {scanOptionsOpen ? (
                    <ChevronUp className='h-3.5 w-3.5 text-muted' />
                  ) : (
                    <ChevronDown className='h-3.5 w-3.5 text-muted' />
                  )}
                </button>

                {scanOptionsOpen && (
                  <div id='ocr-scan-cleanup-options' className='mt-3 space-y-3'>
                    {!preprocess && (
                      <p className='text-[11px] leading-relaxed text-muted'>
                        Enable scan cleanup above (in Skip text mode) to apply these settings.
                      </p>
                    )}
                    <div>
                      <label
                        htmlFor='ocr-cleanup-mode'
                        className='mb-1 block text-[11px] text-muted'
                      >
                        Cleanup mode
                      </label>
                      <select
                        id='ocr-cleanup-mode'
                        aria-label='Cleanup mode'
                        value={cleanupMode}
                        disabled={!preprocess}
                        onChange={(event) =>
                          setCleanupMode(event.target.value as EnhanceCleanupMode)
                        }
                        className='w-full rounded-lg border border-input-border bg-surface-2 px-2.5 py-1.5 text-xs text-foreground focus:border-accent focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50'
                      >
                        {CLEANUP_MODE_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className='space-y-2 pt-0.5'>
                      <label
                        className={`flex items-center gap-2 ${
                          preprocess ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'
                        }`}
                      >
                        <input
                          type='checkbox'
                          aria-label='Straighten crooked pages'
                          checked={deskew}
                          disabled={!preprocess}
                          onChange={(event) => setDeskew(event.target.checked)}
                          className='h-3.5 w-3.5 rounded accent-accent'
                        />
                        <span className='text-xs text-foreground'>Straighten crooked pages</span>
                      </label>

                      <label
                        className={`flex items-center gap-2 ${
                          preprocess ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'
                        }`}
                      >
                        <input
                          type='checkbox'
                          aria-label='Remove shadows'
                          checked={removeShadows}
                          disabled={!preprocess}
                          onChange={(event) => setRemoveShadows(event.target.checked)}
                          className='h-3.5 w-3.5 rounded accent-accent'
                        />
                        <span className='text-xs text-foreground'>Remove shadows</span>
                      </label>

                      <label
                        className={`flex items-center gap-2 ${
                          preprocess ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'
                        }`}
                      >
                        <input
                          type='checkbox'
                          aria-label='Scanned pages only'
                          checked={onlyScannedPages}
                          disabled={!preprocess}
                          onChange={(event) => setOnlyScannedPages(event.target.checked)}
                          className='h-3.5 w-3.5 rounded accent-accent'
                        />
                        <span className='text-xs text-foreground'>Scanned pages only</span>
                      </label>
                    </div>

                    <div className='pt-1'>
                      <span className='mb-1.5 block text-[11px] text-muted'>Resolution</span>
                      <div
                        role='group'
                        aria-label='Resolution'
                        className='grid grid-cols-3 gap-1.5'
                      >
                        {ENHANCE_DPI_OPTIONS.map((value) => {
                          const active = dpi === value
                          return (
                            <button
                              key={value}
                              type='button'
                              disabled={!preprocess}
                              aria-pressed={active}
                              onClick={() => setDpi(value)}
                              className={`rounded-lg border px-2 py-1 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50 ${
                                active
                                  ? 'border-accent-border bg-accent-subtle font-semibold text-accent-text'
                                  : 'border-border bg-surface-2 font-medium text-muted hover:text-foreground'
                              }`}
                            >
                              {`${value} DPI`}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        }
        preview={{
          title: '02 — Scanned page preview',
          aside: plusLanguageLabels || 'No language',
          children: (
            <ScrollableRegion variant="pdf" aria-label="Scanned page preview">
              <PdfFirstPage url={fileUrl} />
              <p className='mt-2.5 text-center text-xs text-muted'>
                {isTextOutput
                  ? 'Output exports recognized text as a UTF-8 plain text (.txt) file.'
                  : 'Output keeps the same layout with selectable, copy-pasteable text.'}
              </p>
            </ScrollableRegion>
          ),
        }}
      />
  )
}
