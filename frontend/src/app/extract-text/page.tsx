'use client'

import { useDeferredValue, useMemo, useState } from 'react'
import {
  FileText,
  RefreshCw,
  Copy,
  Check,
  Search,
  Download,
  SlidersHorizontal,
} from 'lucide-react'
import InlineOcrSettings from '@/components/ocr/InlineOcrSettings'
import AlertBanner from '@/components/tool/AlertBanner'
import PageRangeInput from '@/components/tool/PageRangeInput'
import ToolShell from '@/components/tool/ToolShell'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import FormField from '@/components/tool/FormField'
import { useFileJob } from '@/hooks/useFileJob'
import { useInlineOcrOptions } from '@/hooks/useInlineOcrOptions'
import { usePdfPageRange } from '@/hooks/usePdfPageRange'
import { useToolHandoffs } from '@/hooks/useToolHandoffs'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { BATCH_CONCURRENCY, MAX_RENDER_PAGES, MAX_SOURCE_PAGES } from '@/lib/limits'
import type { InlineOcrMode } from '@/lib/ocr'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'

type ExtractTextArgs = {
  file: File
  export_txt: boolean
  pages: string
  language: string
  ocrMode: InlineOcrMode
  preprocess: boolean
}

function buildExtractTextFormData({
  file,
  export_txt,
  pages,
  language,
  ocrMode,
  preprocess,
}: ExtractTextArgs): FormData {
  return buildSingleFileFormData(file, {
    export_txt,
    pages,
    language,
    ocr_mode: ocrMode,
    preprocess,
  })
}

const extractTextSubmitter = (args: ExtractTextArgs) =>
  submitJob('/api/v1/extract-text', buildExtractTextFormData(args))

const HIGHLIGHT_LIMIT = 200
const NO_TEXT_SENTINEL = 'No text could be extracted from this document.'

export default function ExtractTextPage() {
  const [file, setFile] = useState<File | null>(null)
  const [pages, setPages] = useState('all')
  const [batchActive, setBatchActive] = useState(false)
  const ocr = useInlineOcrOptions({ enabled: Boolean(file) || batchActive })
  const maxPages = ocr.ocrMode === 'always' ? MAX_RENDER_PAGES : MAX_SOURCE_PAGES
  const pageRangeLimitHint =
    ocr.ocrMode === 'always'
      ? `Always OCR mode is limited to ${MAX_RENDER_PAGES} pages per job.`
      : undefined

  // Text display states
  const [copied, setCopied] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')

  const fileUrl = useObjectUrl(file)
  const {
    pageCount,
    countingPages,
    effectivePages,
    pagesError,
    pageCountError,
  } = usePdfPageRange({
    file,
    fileUrl,
    pages,
    maxPages,
    treatNullCountAsCounting: true,
  })

  const job = useFileJob<ExtractTextArgs>(extractTextSubmitter)
  const { ocrBusy, ocrError, clearOcrError, handoffToOcr } = useToolHandoffs('/extract-text')

  const isAllPages = effectivePages.toLowerCase() === 'all'
  const ocrModeSummary = ocr.formatSummary('No OCR')
  const fileMeta = `${isAllPages ? 'All pages' : `Pages ${effectivePages}`} · ${ocrModeSummary}`
  const submitDisabled =
    Boolean(pagesError) ||
    countingPages ||
    (Boolean(file) && pageCount === null) ||
    ocr.missingLanguage

  // Derived, not copied into state: a failed re-submit clears `job.data`, and a local copy
  // would keep showing the previous document's text.
  const extractedText =
    typeof job.data?.text === 'string'
      ? job.data.text
      : typeof job.data?.extracted_text === 'string'
        ? job.data.extracted_text
        : ''

  const resultNotice =
    job.notice ??
    (typeof job.data?.notice === 'string' && job.data.notice.trim() ? job.data.notice : null)

  // The backend returns a sentence explaining that no text was found. Counting its words as
  // "extracted content" produced 8 words / 46 characters for a scan. Treat it as a zero result.
  const hasText = extractedText.trim().length > 0 && extractedText.trim() !== NO_TEXT_SENTINEL

  const handleFileAccepted = (nextFile: File | null) => {
    clearOcrError()
    setFile(nextFile)
    setPages('all')
  }

  const handleSubmit = async () => {
    if (!file || submitDisabled) return
    clearOcrError()
    await job.submit({
      file,
      export_txt: false,
      pages: effectivePages,
      ...ocr.submissionFields,
    })
  }

  const handleRetryWithAutoOcr = async () => {
    if (!file || Boolean(pagesError)) return
    clearOcrError()
    ocr.setOcrMode('auto')
    await job.submit({
      file,
      export_txt: false,
      pages: effectivePages,
      language: ocr.submissionFields.language,
      ocrMode: 'auto',
      preprocess: ocr.preprocess,
    })
  }

  const handleReset = () => {
    setFile(null)
    setPages('all')
    ocr.reset()
    clearOcrError()
    job.reset()
    setSearchQuery('')
    setCopied(false)
  }

  const handleBatchEscalate = () => {
    setFile(null)
    clearOcrError()
    setSearchQuery('')
    setCopied(false)
    job.reset()
  }

  const handleAdjustSettings = () => {
    clearOcrError()
    setSearchQuery('')
    setCopied(false)
    job.reset()
  }

  const handleCopy = () => {
    if (!extractedText) return
    navigator.clipboard.writeText(extractedText)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleDownloadTxt = () => {
    if (!hasText) return
    const blob = new Blob([extractedText], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = outputFileName('extracted', file?.name, '.txt')
    document.body.appendChild(link)
    link.click()
    link.remove()
    // Keep the Blob URL alive briefly so Safari/Firefox can start consuming the download.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  // Highlight matches in the extracted text (simple search display).
  //
  // The search box lives in the same subtree as a document-sized result, so doing this work on
  // the urgent render made typing lag on a 300-page dump. `useDeferredValue` lets the input
  // paint first and recomputes the highlight at a lower priority; the counts are memoised so
  // they are not recalculated for every keystroke that does not change them.
  const deferredQuery = useDeferredValue(searchQuery)
  const searchLower = deferredQuery.trim().toLowerCase()

  const wordCount = useMemo(
    () => (extractedText ? (extractedText.match(/\S+/g)?.length ?? 0) : 0),
    [extractedText],
  )
  const charCount = extractedText.length

  const matchCount = useMemo(() => {
    if (!searchLower || !extractedText) return 0
    return extractedText.toLowerCase().split(searchLower).length - 1
  }, [extractedText, searchLower])

  const highlighted = useMemo(() => {
    if (!searchLower || !extractedText) return extractedText
    const escaped = searchLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const parts = extractedText.split(new RegExp(`(${escaped})`, 'gi'))

    // A 120-page dump can hold thousands of matches; one element per segment made the
    // whole result a 93 ms long task. Wrap only the first HIGHLIGHT_LIMIT matches and
    // fold every later segment into one trailing <span> so node count is ~2×200.
    const nodes: React.ReactNode[] = []
    let plain = ''
    let wrapped = 0
    for (const part of parts) {
      if (wrapped < HIGHLIGHT_LIMIT && part.toLowerCase() === searchLower) {
        if (plain) {
          nodes.push(<span key={nodes.length}>{plain}</span>)
          plain = ''
        }
        nodes.push(
          <mark key={nodes.length} className="bg-accent/30 text-foreground rounded-sm px-0.5">
            {part}
          </mark>,
        )
        wrapped += 1
      } else {
        plain += part
      }
    }
    if (plain) nodes.push(<span key={nodes.length}>{plain}</span>)
    return nodes
  }, [extractedText, searchLower])

  const textResult = job.isDone ? (
      hasText ? (
        <div className="mx-auto w-full max-w-[1400px] min-w-0 text-left space-y-3">
          {resultNotice ? (
            <AlertBanner tone="warning" className="w-full">
              {resultNotice}
            </AlertBanner>
          ) : null}
          <div className="min-w-0 rounded-xl border border-card-border bg-surface shadow-sm overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 min-w-0 px-3.5 sm:px-4 py-3 border-b border-border">
              <div className="min-w-0">
                <h2 className="text-[13px] font-semibold truncate">Extracted Content</h2>
                <p className="text-[11px] font-mono tabular-nums text-muted mt-0.5">
                  {wordCount.toLocaleString()} words &bull; {charCount.toLocaleString()} characters
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold hover:bg-surface-2 transition-colors cursor-pointer"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                      <span className="text-success">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                      <span>Copy Text</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleDownloadTxt}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-xs font-semibold text-accent-foreground hover:bg-accent-hover transition-colors cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Download .txt</span>
                </button>
                <button
                  type="button"
                  onClick={handleAdjustSettings}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold hover:bg-surface-2 transition-colors cursor-pointer"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                  <span>Adjust settings</span>
                </button>
                <button
                  type="button"
                  onClick={handleReset}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold hover:bg-surface-2 transition-colors cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                  <span className="hidden sm:inline">Extract Another</span>
                  <span className="sm:hidden">New</span>
                </button>
              </div>
            </div>
            <div className="flex flex-col gap-3 p-3 sm:p-4">
              <FormField label="Search within extracted text" srOnlyLabel>
                {(fieldProps) => (
                  <div className="relative">
                    <Search
                      className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted pointer-events-none"
                      aria-hidden="true"
                    />
                    <input
                      {...fieldProps}
                      type="text"
                      placeholder="Search within extracted text..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="w-full h-10 pl-10 pr-4 rounded-lg border border-input-border bg-background text-sm text-foreground focus:outline-none focus:border-accent transition-colors"
                    />
                  </div>
                )}
              </FormField>
              {searchQuery && (
                <p className="text-xs text-muted" aria-live="polite">
                  {matchCount > 0
                    ? `${matchCount.toLocaleString()} ${matchCount === 1 ? 'match' : 'matches'} for "${searchQuery}"`
                    : `No matches for "${searchQuery}"`}
                  {matchCount > HIGHLIGHT_LIMIT
                    ? ` · Showing first ${HIGHLIGHT_LIMIT} of ${matchCount.toLocaleString()} matches`
                    : ''}
                </p>
              )}
              <ScrollableRegion
                variant="custom"
                aria-label="Extracted text"
                className="h-[min(24rem,55vh)] overflow-y-auto rounded-lg border border-border bg-background p-4 font-mono text-sm leading-relaxed whitespace-pre-wrap break-words select-text selection:bg-accent/30"
              >
                {highlighted}
              </ScrollableRegion>
            </div>
          </div>
        </div>
      ) : (
        <div className="mx-auto w-full max-w-xl min-w-0 space-y-3">
          {resultNotice ? (
            <AlertBanner tone="warning" className="w-full">
              {resultNotice}
            </AlertBanner>
          ) : null}
          <div className="flex w-full min-w-0 flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-surface p-6 text-center">
            <p className="text-sm font-semibold">No text found</p>
            <p className="max-w-[40ch] text-xs leading-relaxed text-muted">
              {ocr.ocrMode === 'off'
                ? 'This PDF has no selectable text (it may be scanned images). Retry with Auto OCR, adjust settings, or open it in OCR PDF.'
                : job.data?.ocr_applied
                  ? 'OCR ran on this PDF but found no readable text. Adjust settings to change the OCR language, scan cleanup, or page range, or open it in OCR PDF.'
                  : 'No readable text was found in this PDF. Adjust settings to change the OCR language, scan cleanup, or page range, or open it in OCR PDF.'}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {ocr.ocrMode === 'off' ? (
                <button
                  type="button"
                  disabled={!file || Boolean(pagesError)}
                  onClick={() => {
                    void handleRetryWithAutoOcr()
                  }}
                  className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  <span>Retry with Auto OCR</span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={handleAdjustSettings}
                className={
                  ocr.ocrMode === 'off'
                    ? 'inline-flex h-10 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-semibold transition-colors hover:bg-surface-2 cursor-pointer'
                    : 'inline-flex h-10 items-center gap-1.5 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover cursor-pointer'
                }
              >
                <SlidersHorizontal
                  className={ocr.ocrMode === 'off' ? 'h-4 w-4 text-muted' : 'h-4 w-4'}
                  aria-hidden="true"
                />
                <span>Adjust settings</span>
              </button>
              <button
                type="button"
                disabled={!file || Boolean(ocrBusy)}
                onClick={() => {
                  if (file) void handoffToOcr(file)
                }}
                className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-semibold transition-colors hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
              >
                <FileText className="h-4 w-4 text-muted" aria-hidden="true" />
                <span>{ocrBusy ? 'Opening OCR PDF...' : 'Run OCR first'}</span>
              </button>
              <button
                type="button"
                onClick={handleReset}
                className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-semibold transition-colors hover:bg-surface-2 cursor-pointer"
              >
                <RefreshCw className="h-4 w-4 text-muted" aria-hidden="true" />
                <span>Try Another File</span>
              </button>
            </div>
            {ocrError ? (
              <AlertBanner tone="danger" className="mt-1 w-full max-w-md" onDismiss={clearOcrError}>
                {ocrError}
              </AlertBanner>
            ) : null}
          </div>
        </div>
      )
    ) : undefined

  const shellJob = resultNotice ? { ...job, notice: null } : job

  return (
    <>
      <LiveStatusRegion politeness="polite" message={copied ? 'Text copied to clipboard' : ''} />
      <ToolShell
        icon={<FileText className="h-5 w-5" />}
        title="Extract Text"
        subtitle="Extract text content from PDF files and download as txt or view instantly."
        file={file}
        onFileAccepted={handleFileAccepted}
        onBatchModeChange={setBatchActive}
        supportsBatch
        batch={{
          endpoint: '/api/v1/extract-text',
          buildFormData: (forFile) =>
            buildExtractTextFormData({
              file: forFile,
              export_txt: true,
              pages: effectivePages,
              ...ocr.submissionFields,
            }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'extracted',
          jsonName: (forFile) => outputFileName('extracted', forFile.name, '.txt'),
        }}
        onReset={handleReset}
        onBatchEscalate={handleBatchEscalate}
        onRetry={handleAdjustSettings}
        hasUnsavedChanges={!isAllPages || ocr.hasChanges}
        fileMeta={fileMeta}
        job={shellJob}
        onSubmit={handleSubmit}
        submitLabel="Extract Text"
        submitDisabled={submitDisabled}
        validationError={ocr.validationError ?? (file ? pageCountError : null)}
        dropzoneHint="Preview extracted text inline with word counts, then copy or download as a .txt file."
        busyMessage="Extracting PDF text content..."
        doneTitle="Text Extracted!"
        doneBody="Your extracted text is ready to view, copy, or download as a .txt file."
        doneContent={textResult}
        downloadLabel="Download .txt"
        errorTitle="Extraction Failed"
        settings={
          <div className="flex flex-col gap-4 min-w-0">
            <span className="text-[13px] font-semibold">01 — Extract</span>
            <PageRangeInput
              value={pages}
              onChange={setPages}
              pageCount={pageCount}
              countingPages={countingPages}
              error={pagesError}
              maxPages={maxPages}
              limitHint={pageRangeLimitHint}
            />
            <InlineOcrSettings
              options={ocr}
              languageInputId="extract-text-language-search"
            />
          </div>
        }
        preview={{
          title: '02 — Source preview',
          aside: 'page 1',
          children: (
            <ScrollableRegion variant="pdf" aria-label="Source document preview">
              <PdfFirstPage url={fileUrl} />
              <p className="mt-2.5 text-center text-xs text-muted">
                {isAllPages
                  ? 'Extracted text opens inline for search, copy, and direct .txt download.'
                  : `Pages ${effectivePages} will be extracted. Text opens inline for search, copy, and direct .txt download.`}
              </p>
            </ScrollableRegion>
          ),
        }}
      />
    </>
  )
}
