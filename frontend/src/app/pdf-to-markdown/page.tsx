'use client'

import { useId, useMemo, useState } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  RefreshCw,
} from 'lucide-react'

import ToolShell from '@/components/tool/ToolShell'
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/Tabs'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { formatPages } from '@/lib/format'
import { stashFile } from '@/lib/handoff'
import { BATCH_CONCURRENCY, MAX_SOURCE_PAGES } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'

// Defer marked + dompurify until a completed single-file Markdown result actually renders.
const MarkdownPreview = dynamic(() => import('@/components/markdown/MarkdownPreview'), {
  ssr: false,
  loading: () => (
    <div className="py-4 text-xs text-muted">
      Loading preview…
    </div>
  ),
})

type PdfToMarkdownArgs = {
  file: File
  pages: string
  include_images: boolean
  page_separators: boolean
}

const submitter = ({ file, pages, include_images, page_separators }: PdfToMarkdownArgs) =>
  submitJob(
    '/api/v1/pdf-to-markdown',
    buildSingleFileFormData(file, { pages, include_images, page_separators }),
  )

export default function PdfToMarkdownPage() {
  const router = useRouter()
  const [file, setFile] = useState<File | null>(null)
  const [pages, setPages] = useState('all')
  const [includeImages, setIncludeImages] = useState(false)
  const [pageSeparators, setPageSeparators] = useState(true)
  const [tab, setTab] = useState<'preview' | 'raw'>('preview')
  const [copied, setCopied] = useState(false)

  const fileUrl = useObjectUrl(file)
  const { pageCount, loading: hookCountingPages } = usePdfPageCount(fileUrl, file)
  const countingPages = Boolean(file) && (!fileUrl || hookCountingPages)
  const pagesHintId = useId()
  const pagesErrorId = useId()

  const effectivePages = pages.trim() || 'all'
  const parsedPages = useMemo(
    () =>
      parsePageSpec(effectivePages, countingPages ? null : pageCount, {
        allowOpenStart: true,
      }),
    [effectivePages, countingPages, pageCount],
  )
  const overSourceBudget = parsedPages.valid && parsedPages.pages.length > MAX_SOURCE_PAGES
  const pagesError = !parsedPages.valid
    ? parsedPages.error
    : overSourceBudget
      ? effectivePages.toLowerCase() === 'all' && pageCount !== null
        ? `This PDF has ${pageCount} pages. Pick a range of ${MAX_SOURCE_PAGES} or fewer.`
        : `Selected ${parsedPages.pages.length} pages. Pick a range of ${MAX_SOURCE_PAGES} or fewer.`
      : null

  const job = useFileJob<PdfToMarkdownArgs>(submitter)
  const markdown = typeof job.data?.markdown === 'string' ? job.data.markdown : ''
  const scannedPages = Array.isArray(job.data?.scanned_pages) ? job.data.scanned_pages : []
  const warnings = Array.isArray(job.data?.warnings) ? job.data.warnings : []
  const warningDetails = Array.isArray(job.data?.warning_details)
    ? job.data.warning_details.filter(
        (item): item is { code: string; message: string } =>
          Boolean(item) &&
          typeof item.code === 'string' &&
          typeof item.message === 'string' &&
          item.message.trim().length > 0,
      )
    : []
  const bannerCoveredCodes = new Set<string>()
  if (scannedPages.length > 0) {
    bannerCoveredCodes.add('SCANNED_PAGES')
    bannerCoveredCodes.add('NO_TEXT')
  }
  if (warnings.includes('LEGACY_INDIC_FONT')) {
    bannerCoveredCodes.add('LEGACY_INDIC_FONT')
  }
  const extraWarnings = warningDetails.filter((item) => !bannerCoveredCodes.has(item.code))
  const isJsonResult = job.isDone && typeof job.data?.markdown === 'string'
  const hasText = markdown.trim().length > 0

  const handleSubmit = async () => {
    if (!file || pagesError) return
    setCopied(false)
    setTab('preview')
    await job.submit({
      file,
      pages: effectivePages,
      include_images: includeImages,
      page_separators: pageSeparators,
    })
  }

  const handleReset = () => {
    setFile(null)
    setCopied(false)
    setTab('preview')
    job.reset()
  }

  const handleCopy = async () => {
    if (!markdown) return
    await navigator.clipboard.writeText(markdown)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 2000)
  }

  const handleDownloadMarkdown = () => {
    if (!markdown) return
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = outputFileName('markdown', file?.name, '.md')
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  const handleOcrHandoff = async () => {
    if (!file) return
    await stashFile('/ocr', file)
    router.push('/ocr')
  }

  const result = isJsonResult ? (
    <div className="mx-auto w-full max-w-4xl min-w-0 text-left">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold">Markdown ready</h2>
          <p className="mt-1 font-mono text-[11px] tabular-nums text-muted">
            {job.data?.page_count ?? 0} pages &bull; {job.data?.word_count ?? 0} words
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopy}
            disabled={!hasText}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold transition-colors hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? 'Copied' : 'Copy Markdown'}</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadMarkdown}
            disabled={!hasText}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold transition-colors hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Download .md</span>
          </button>
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold transition-colors hover:bg-surface-2 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Start over</span>
          </button>
        </div>
      </div>

      {scannedPages.length > 0 && (
        <div className="mb-3 flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning-subtle px-3 py-2.5 text-left text-xs text-warning">
          <span className="flex items-start gap-2 font-medium">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {hasText ? 'Some pages have no text layer: ' : 'No selectable text found on: '}
              {scannedPages.map((page) => page + 1).join(', ')}
              {hasText ? '. Run OCR first for those pages.' : '. Run OCR PDF first.'}
            </span>
          </span>
          <button
            type="button"
            onClick={handleOcrHandoff}
            className="inline-flex h-8 w-fit items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover cursor-pointer"
          >
            <FileText className="h-3.5 w-3.5" />
            <span>Run OCR first</span>
          </button>
        </div>
      )}

      {warnings.includes('LEGACY_INDIC_FONT') && (
        <div className="mb-3 flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning-subtle px-3 py-2.5 text-left text-xs text-warning">
          <span className="flex items-start gap-2 font-medium">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Legacy non-Unicode Indic font detected; extracted text may appear garbled. Run OCR
              with Hindi or Bengali to get a searchable Unicode layer.
            </span>
          </span>
          <button
            type="button"
            onClick={handleOcrHandoff}
            className="inline-flex h-8 w-fit items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover cursor-pointer"
          >
            <FileText className="h-3.5 w-3.5" />
            <span>Open OCR PDF</span>
          </button>
        </div>
      )}

      {hasText ? (
        <div className="overflow-hidden rounded-xl border border-card-border bg-surface shadow-sm">
          <Tabs value={tab} onValueChange={setTab}>
            <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
              <TabList className="flex gap-1" aria-label="Markdown output format">
                <Tab
                  value="preview"
                  className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition-colors cursor-pointer ${
                    tab === 'preview' ? 'bg-surface-2 text-foreground' : 'text-muted hover:text-foreground'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  Rendered
                </Tab>
                <Tab
                  value="raw"
                  className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition-colors cursor-pointer ${
                    tab === 'raw' ? 'bg-surface-2 text-foreground' : 'text-muted hover:text-foreground'
                  }`}
                >
                  <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Raw
                </Tab>
              </TabList>
              {extraWarnings.length > 0 && (
                <span
                  data-testid="markdown-warning-pill"
                  className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning-subtle px-2.5 py-0.5 text-[11px] font-medium text-warning"
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>
                    {extraWarnings.length} {extraWarnings.length === 1 ? 'warning' : 'warnings'}
                  </span>
                </span>
              )}
            </div>
            {extraWarnings.length > 0 && (
              <div
                data-testid="markdown-warning-list"
                className="border-b border-warning/30 bg-warning-subtle/60 px-3 py-2 text-xs text-warning"
              >
                <ul className="space-y-1">
                  {extraWarnings.map((item) => (
                    <li key={item.code} className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{item.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <TabPanel value="preview" className="max-h-[60vh] overflow-y-auto p-4 focus:outline-none">
              <MarkdownPreview markdown={markdown} />
            </TabPanel>
            <TabPanel value="raw" className="max-h-[60vh] overflow-y-auto p-4 focus:outline-none">
              <pre
                data-testid="markdown-raw"
                className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground"
              >
                {markdown}
              </pre>
            </TabPanel>
          </Tabs>
        </div>
      ) : (
        <p className="rounded-xl border border-border bg-surface px-4 py-6 text-center text-sm text-muted">
          This document has no selectable text. Run OCR PDF, then convert again.
        </p>
      )}
    </div>
  ) : undefined

  return (
    <ToolShell
      icon={<FileText className="h-5 w-5" />}
      title="PDF to Markdown"
      subtitle="Turn PDFs into clean Markdown with headings, lists, tables, and optional images."
      accept={{ 'application/pdf': ['.pdf'] }}
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/pdf-to-markdown',
        buildFormData: (forFile) =>
          buildSingleFileFormData(forFile, {
            pages: pages.trim() || 'all',
            include_images: includeImages,
            page_separators: pageSeparators,
          }),
        concurrency: BATCH_CONCURRENCY,
        operation: 'markdown',
        jsonName: (forFile) => outputFileName('markdown', forFile.name, '.md'),
      }}
      onReset={handleReset}
      onRetry={job.reset}
      replaceAccept="application/pdf,.pdf"
      fileMeta={`${pages || 'all'} pages${includeImages ? ' · images in ZIP' : ''}`}
      job={job}
      onSubmit={handleSubmit}
      submitDisabled={Boolean(pagesError)}
      submitLabel="Convert to Markdown"
      submitHint="Scanned PDFs need OCR first. Markdown preview is available when images are not bundled."
      dropzoneHint={`Up to ${MAX_SOURCE_PAGES} pages. Use a page range for large documents.`}
      busyMessage="Extracting text, tables, and structure..."
      doneTitle="Markdown ready!"
      doneBody={
        includeImages
          ? 'Your Markdown and images are packaged in a ZIP. Download it below.'
          : 'Your Markdown is ready to copy or download.'
      }
      downloadLabel="Download .zip"
      doneContent={result}
      errorTitle="Conversion Failed"
      settings={
        <div className="flex flex-col gap-3">
          <span className="text-[13px] font-semibold">01 - Conversion settings</span>

          <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
            <span className="flex items-center justify-between gap-2">
              <span>Page range</span>
              <span className="font-mono text-[11px] tabular-nums text-muted">
                {countingPages
                  ? 'counting…'
                  : pageCount !== null
                    ? formatPages(pageCount)
                    : `up to ${MAX_SOURCE_PAGES} per job`}
              </span>
            </span>
            <input
              type="text"
              value={pages}
              onChange={(event) => setPages(event.target.value)}
              placeholder="all, or 1-3, 5"
              aria-invalid={Boolean(pagesError) || undefined}
              aria-describedby={pagesError ? `${pagesErrorId} ${pagesHintId}` : pagesHintId}
              className={`h-10 rounded-lg border bg-background px-3 text-sm text-foreground placeholder:text-muted focus:ring-2 focus:ring-ring focus:outline-none ${
                pagesError
                  ? 'border-danger focus:border-danger'
                  : 'border-input-border focus:border-accent'
              }`}
            />
            {pagesError && (
              <span id={pagesErrorId} role="alert" className="text-xs font-semibold text-danger">
                {pagesError}
              </span>
            )}
            <span id={pagesHintId} className="text-[11px] font-normal text-muted">
              <code>all</code>, or a range like <code>1-3, 5</code>. Up to {MAX_SOURCE_PAGES} pages
              per job.
            </span>
          </label>

          <label className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2.5 text-xs font-medium">
            <span>
              Include images
              <span className="mt-0.5 block font-normal text-muted">Returns a ZIP download.</span>
            </span>
            <input
              type="checkbox"
              checked={includeImages}
              onChange={(event) => setIncludeImages(event.target.checked)}
              className="h-4 w-4 accent-[var(--accent-signal)]"
            />
          </label>

          <label className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2.5 text-xs font-medium">
            <span>
              Page separators
              <span className="mt-0.5 block font-normal text-muted">Insert --- between pages.</span>
            </span>
            <input
              type="checkbox"
              checked={pageSeparators}
              onChange={(event) => setPageSeparators(event.target.checked)}
              className="h-4 w-4 accent-[var(--accent-signal)]"
            />
          </label>
        </div>
      }
      preview={{
        title: '02 - Source preview',
        aside: 'page 1',
        children: (
          <ScrollableRegion variant="pdf" aria-label="Source document preview">
              <PdfFirstPage url={fileUrl} />
            <p className="mt-2.5 text-center text-xs text-muted">
              {includeImages
                ? 'Images are extracted into the downloaded ZIP; preview is text-only.'
                : 'Markdown is previewed after conversion.'}
            </p>
          </ScrollableRegion>
        ),
      }}
    />
  )
}
