'use client'

import { useCallback, useDeferredValue, useMemo, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import { FileCode2, Globe, Lock, UploadCloud, X } from 'lucide-react'
import { marked } from 'marked'

import ErrorBoundary from '@/components/ErrorBoundary'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ToolShell, { PreviewAction, ToolShellResetButton } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { MAX_CONTENT_BYTES, MAX_CONTENT_MB } from '@/lib/limits'
import {
  buildMarkdownPreviewCss,
  MARKDOWN_PRESET_LABELS,
  type MarkdownPreset,
} from '@/lib/markdownPresets'

const PREVIEW_MAX_BYTES = 500 * 1024
const HEADER_FOOTER_MAX_CHARS = 120
const PREVIEW_CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline';\">"

const PREVIEW_CSS = `
html, body { margin: 0; padding: 0; background: #fff; color: #1f2328; }
body {
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI",
    "Noto Sans Devanagari", "Noto Sans Bengali", "Lohit Devanagari", "Lohit Bengali",
    Arial, sans-serif;
  font-size: 13px;
  line-height: 1.55;
  padding: 0;
}
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 0.9em 0 0.4em; }
h1:first-child, h2:first-child, h3:first-child, p:first-child { margin-top: 0; }
h1 { font-size: 1.75em; }
h2 { font-size: 1.4em; }
h3 { font-size: 1.15em; }
p { margin: 0 0 0.7em; }
a { color: #0969da; text-decoration: underline; }
img { max-width: 100%; height: auto; }
pre, code { white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; }
pre { padding: 10px; background: #f6f8fa; border: 1px solid #d0d7de; border-radius: 6px; }
code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
table { width: 100%; border-collapse: collapse; margin: 0.75em 0; }
th, td { border: 1px solid #d0d7de; padding: 4px 7px; text-align: left; vertical-align: top; }
th { background: #f6f8fa; }
blockquote { margin: 0.75em 0; padding-left: 0.8em; border-left: 3px solid #d0d7de; color: #57606a; }
ul, ol { padding-left: 1.6em; }
li { margin: 0.15em 0; }
.contains-task-list { padding-left: 1.2em; }
.task-list-item { list-style: none; }
.task-list-item-checkbox { margin-right: 0.4em; }
`

const PAGE_SIZE_OPTIONS = [
  { value: 'A3', label: 'A3', widthMm: 297, heightMm: 420 },
  { value: 'A4', label: 'A4', widthMm: 210, heightMm: 297 },
  { value: 'A5', label: 'A5', widthMm: 148, heightMm: 210 },
  { value: 'Letter', label: 'Letter', widthMm: 215.9, heightMm: 279.4 },
  { value: 'Legal', label: 'Legal', widthMm: 215.9, heightMm: 355.6 },
  { value: 'SinglePage', label: 'Single page', widthMm: 210, heightMm: 380 },
] as const

const MARGIN_META: Record<string, { label: string; previewPx: number }> = {
  normal: { label: '20 mm margins', previewPx: 24 },
  narrow: { label: '10 mm margins', previewPx: 12 },
  none: { label: '0 mm margins', previewPx: 0 },
}

type Mode = 'markdown' | 'html'
type SourceMode = 'url' | 'html' | 'upload'
type Pane = 'editor' | 'preview'

interface WebToPdfWorkspaceProps {
  mode: Mode
}

interface SubmitArgs {
  content?: string
  url?: string
  page_size: string
  orientation: string
  margins: string
  preset: MarkdownPreset
  allow_remote_images: boolean
  header_text: string
  footer_text: string
  show_page_numbers: boolean
}

function isLikelyPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost')
  ) {
    return true
  }
  if (
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('169.254.') ||
    host.startsWith('192.168.')
  ) {
    return true
  }
  const match172 = /^172\.(\d{1,3})\./.exec(host)
  if (match172) {
    const second = Number(match172[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

function validateUrlInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return 'Enter a valid http:// or https:// webpage URL.'
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'Only http:// and https:// URLs are supported.'
  }
  if (parsed.username || parsed.password) {
    return 'URLs with embedded credentials are not allowed.'
  }
  if (!parsed.hostname) {
    return 'Enter a valid public webpage URL.'
  }
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    return 'Only standard web ports (80 and 443) are supported.'
  }
  if (isLikelyPrivateHost(parsed.hostname)) {
    return 'Private, loopback, and local network addresses are blocked.'
  }
  return null
}

function ContentFileLoader({
  mode,
  onLoad,
  error,
}: {
  mode: Mode
  onLoad: (file: File) => void
  error: string | null
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const isMarkdown = mode === 'markdown'
  const accept = isMarkdown ? '.md,.markdown,.txt,text/markdown,text/plain' : '.html,.htm,text/html'
  const label = isMarkdown ? 'Load Markdown file' : 'Load HTML file'

  return (
    <div
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault()
        setDragging(false)
        const file = event.dataTransfer.files?.[0]
        if (file) onLoad(file)
      }}
      className={`rounded-xl border border-dashed px-3 py-3 text-center transition-colors has-[:focus-visible]:border-transparent has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring ${
        dragging ? 'border-accent bg-accent-subtle' : 'border-border bg-background'
      }`}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        aria-label={label}
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file) onLoad(file)
          event.target.value = ''
        }}
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-[11px] font-semibold hover:bg-surface-2 focus-visible:outline-none!"
      >
        <UploadCloud className="h-3.5 w-3.5" aria-hidden="true" />
        {label}
      </button>
      <p className="mt-1.5 text-[10px] text-muted">
        or drop a {isMarkdown ? '.md' : '.html'} file here · max {MAX_CONTENT_MB} MB
      </p>
      {error && <p className="mt-1.5 text-[10px] font-medium text-danger">{error}</p>}
    </div>
  )
}

function buildPreview(content: string, mode: Mode, preset: MarkdownPreset): string {
  if (typeof window === 'undefined') return ''
  let raw = ''
  try {
    raw =
      mode === 'markdown'
        ? (marked.parse(content, { async: false, gfm: true }) as string)
        : content
  } catch {
    raw = ''
  }
  const safe = DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    ADD_TAGS: ['style'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'applet', 'form', 'link', 'meta', 'base'],
    FORBID_ATTR: ['srcdoc'],
  })
  const stylesheet = mode === 'markdown' ? buildMarkdownPreviewCss(preset) : PREVIEW_CSS
  return `<!doctype html><html><head>${PREVIEW_CSP}<style>${stylesheet}</style></head><body>${safe}</body></html>`
}

function pausedPreview(): string {
  return `<!doctype html><html><head>${PREVIEW_CSP}<style>${PREVIEW_CSS}</style></head><body><p style="color:#57606a">Preview paused for documents over 500 KB. Export still renders the full document.</p></body></html>`
}

function getPaperAspectRatio(pageSize: string, orientation: string): string {
  const spec = PAGE_SIZE_OPTIONS.find((item) => item.value === pageSize) ?? PAGE_SIZE_OPTIONS[1]
  if (pageSize === 'SinglePage') {
    const width = orientation === 'landscape' ? 297 : 210
    return `${width} / ${spec.heightMm}`
  }
  const width = orientation === 'landscape' ? spec.heightMm : spec.widthMm
  const height = orientation === 'landscape' ? spec.widthMm : spec.heightMm
  return `${width} / ${height}`
}

function LiveHtmlPreview({
  content,
  contentBytes,
  mode,
  preset,
  urlMode,
  urlValue,
  pageSize,
  orientation,
  margins,
  headerText,
  footerText,
  showPageNumbers,
}: {
  content: string
  contentBytes: number
  mode: Mode
  preset: MarkdownPreset
  urlMode: boolean
  urlValue: string
  pageSize: string
  orientation: string
  margins: string
  headerText: string
  footerText: string
  showPageNumbers: boolean
}) {
  const previewDoc = useMemo(
    () =>
      urlMode
        ? ''
        : contentBytes > PREVIEW_MAX_BYTES
          ? pausedPreview()
          : buildPreview(content, mode, preset),
    [urlMode, contentBytes, content, mode, preset],
  )

  const aspectRatio = getPaperAspectRatio(pageSize, orientation)
  const marginPx = (MARGIN_META[margins] ?? MARGIN_META.normal).previewPx
  const trimmedHeader = headerText.trim()
  const trimmedFooter = footerText.trim()
  const showFooterBar = Boolean(trimmedFooter) || showPageNumbers

  const trimmedUrl = urlValue.trim()
  let displayHost = ''
  let displayPath = ''
  if (trimmedUrl) {
    try {
      const parsed = new URL(trimmedUrl)
      displayHost = parsed.host
      displayPath = `${parsed.pathname}${parsed.search}` || '/'
    } catch {
      displayHost = trimmedUrl
    }
  }

  return (
    <div className="flex flex-1 items-start justify-center overflow-y-auto bg-surface-2/70 p-4 sm:p-6">
      <div
        data-testid="preview-paper-sheet"
        data-page-size={pageSize}
        data-orientation={orientation}
        data-margins={margins}
        data-preset={mode === 'markdown' ? preset : undefined}
        style={{
          aspectRatio,
          padding: `${marginPx}px`,
        }}
        className={`flex w-full shrink-0 flex-col justify-between rounded-sm bg-white text-[#1f2328] shadow-[0_12px_32px_rgba(0,0,0,0.28)] ring-1 ring-black/10 transition-[aspect-ratio,padding] duration-150 ${
          orientation === 'landscape' ? 'max-w-[600px]' : 'max-w-[440px]'
        }`}
      >
        {trimmedHeader && (
          <div
            data-testid="preview-header-bar"
            className="mb-2 border-b border-[#d0d7de] pb-1.5 text-center text-[11px] font-medium text-[#57606a]"
          >
            {trimmedHeader}
          </div>
        )}

        <div className="flex min-h-[260px] flex-1 flex-col overflow-hidden">
          {urlMode ? (
            <div className="flex flex-1 flex-col gap-3 py-1">
              <div className="flex flex-col gap-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[#57606a]">
                  Static URL Capture
                </span>
                <h3 className="break-all text-base font-semibold tracking-tight text-[#1f2328]">
                  {displayHost || 'Enter a public webpage URL'}
                </h3>
                {displayPath && (
                  <p className="break-all font-mono text-[11px] text-[#57606a]">{displayPath}</p>
                )}
              </div>
              <p className="text-xs leading-relaxed text-[#57606a]">
                Click <strong className="font-semibold text-[#1f2328]">Export PDF</strong> to fetch
                this public webpage in an isolated worker, inline linked CSS stylesheets, sanitize
                HTML with scripts disabled, and render the print layout shown here.
              </p>
              <div className="mt-auto rounded-md border border-[#d0d7de] bg-[#f6f8fa] p-2.5 text-[11px] text-[#57606a]">
                <p className="font-medium text-[#1f2328]">Print geometry preview</p>
                <p className="mt-0.5">
                  Paper aspect ratio, margin inset, running header, footer, and page numbers update
                  live as you change layout controls.
                </p>
              </div>
            </div>
          ) : (
            <iframe
              title="Live preview"
              sandbox=""
              data-scrollable-preview
              srcDoc={previewDoc}
              className="h-full min-h-[300px] w-full flex-1 border-0 bg-white"
            />
          )}
        </div>

        {showFooterBar && (
          <div
            data-testid="preview-footer-bar"
            className="mt-2 flex items-center justify-between gap-2 border-t border-[#d0d7de] pt-1.5 text-[11px] text-[#57606a]"
          >
            <span data-testid="preview-footer-text">{trimmedFooter || '\u00A0'}</span>
            {showPageNumbers && <span data-testid="preview-page-number">Page 1 of 1</span>}
          </div>
        )}
      </div>
    </div>
  )
}

export default function WebToPdfWorkspace({ mode }: WebToPdfWorkspaceProps) {
  const isMarkdown = mode === 'markdown'
  const defaultFileName = isMarkdown ? 'document.md' : 'document.html'
  const [sourceMode, setSourceMode] = useState<SourceMode>('url')
  const [url, setUrl] = useState('')
  const [content, setContent] = useState('')
  const [fileName, setFileName] = useState(defaultFileName)
  const [pageSize, setPageSize] = useState('A4')
  const [orientation, setOrientation] = useState('portrait')
  const [margins, setMargins] = useState('normal')
  const [preset, setPreset] = useState<MarkdownPreset>('github')
  const [headerText, setHeaderText] = useState('')
  const [footerText, setFooterText] = useState('')
  const [showPageNumbers, setShowPageNumbers] = useState(false)
  const [allowRemoteImages, setAllowRemoteImages] = useState(false)
  const [pane, setPane] = useState<Pane>('editor')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  const isUrlMode = !isMarkdown && sourceMode === 'url'
  const urlValidationError = useMemo(() => (isUrlMode ? validateUrlInput(url) : null), [isUrlMode, url])

  const submitter = useCallback(
    (args: SubmitArgs) => {
      const form = new FormData()
      form.append('page_size', args.page_size)
      form.append('orientation', args.orientation)
      form.append('margins', args.margins)
      form.append('allow_remote_images', String(args.allow_remote_images))
      if (args.header_text.trim()) form.append('header_text', args.header_text.trim())
      if (args.footer_text.trim()) form.append('footer_text', args.footer_text.trim())
      form.append('show_page_numbers', String(args.show_page_numbers))

      if (mode === 'markdown') {
        const markdownEndpoint = '/api/v1/markdown-to-pdf'
        form.append('content', args.content ?? '')
        form.append('preset', args.preset)
        return submitJob(markdownEndpoint, form)
      }

      const htmlEndpoint = '/api/v1/html-to-pdf'
      if (args.url) {
        form.append('url', args.url)
      } else {
        form.append('content', args.content ?? '')
      }
      return submitJob(htmlEndpoint, form)
    },
    [mode],
  )

  const job = useFileJob<SubmitArgs>(submitter)

  // Byte count and the preview follow the *deferred* value: computing them on the urgent render
  // would re-encode and re-sanitize the whole document (up to 5 MB) on every keystroke.
  const deferredContent = useDeferredValue(content)
  const contentBytes = useMemo(
    () => new TextEncoder().encode(deferredContent).length,
    [deferredContent],
  )
  const contentTooLarge = contentBytes > MAX_CONTENT_BYTES

  const loadFile = useCallback(
    async (file: File) => {
      setLoadError(null)
      const allowed = isMarkdown ? ['.md', '.markdown', '.txt'] : ['.html', '.htm']
      const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase()
      if (!allowed.includes(extension)) {
        setLoadError(`Load a ${isMarkdown ? '.md' : '.html'} file into this editor.`)
        return
      }
      if (file.size > MAX_CONTENT_BYTES) {
        setLoadError(`That file is over the ${MAX_CONTENT_MB} MB limit.`)
        return
      }
      try {
        const text = await file.text()
        setContent(text)
        setFileName(file.name)
        if (!isMarkdown) setSourceMode('html')
        setPane('editor')
        job.reset()
      } catch {
        setLoadError('Could not read that file. Choose a UTF-8 text file.')
      }
    },
    [job, isMarkdown],
  )

  const handleReset = () => {
    if (job.isDone) {
      // "Start over" after a successful export returns to the workspace without deleting the
      // user's document or URL.
      setPane('editor')
      setPreviewOpen(false)
      job.reset()
      return
    }
    if (isUrlMode) {
      setUrl('')
    } else {
      setContent('')
      setFileName(defaultFileName)
    }
    setLoadError(null)
    setPane('editor')
    setPreviewOpen(false)
    job.reset()
  }

  const canSubmit = isUrlMode
    ? Boolean(url.trim()) && !urlValidationError
    : Boolean(content.trim()) && !contentTooLarge

  const handleSubmit = () => {
    if (!canSubmit) return
    void job.submit({
      ...(isUrlMode ? { url: url.trim() } : { content }),
      page_size: pageSize,
      orientation,
      margins,
      preset,
      allow_remote_images: allowRemoteImages,
      header_text: headerText,
      footer_text: footerText,
      show_page_numbers: showPageNumbers,
    })
  }

  const title = isMarkdown ? 'Markdown to PDF' : 'HTML to PDF'
  const subtitle = isMarkdown
    ? 'Write or paste Markdown and export a clean, print-ready PDF.'
    : 'Convert a webpage URL or HTML markup into a print-ready PDF.'

  const pageSizeLabel =
    PAGE_SIZE_OPTIONS.find((item) => item.value === pageSize)?.label ?? pageSize
  const orientationLabel = orientation === 'landscape' ? 'Landscape' : 'Portrait'
  const marginLabel = (MARGIN_META[margins] ?? MARGIN_META.normal).label
  const presetLabel = MARKDOWN_PRESET_LABELS[preset]
  const previewMetaText = isMarkdown
    ? `${pageSizeLabel} · ${orientationLabel} · ${marginLabel} · ${presetLabel} · Safe preview`
    : `${pageSizeLabel} · ${orientationLabel} · ${marginLabel} · Safe preview`

  const settings = (
    <div className="flex flex-col gap-3">
      <span className="text-[13px] font-semibold">01 — Layout</span>

      <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
        <span>Page size</span>
        <select
          value={pageSize}
          onChange={(event) => setPageSize(event.target.value)}
          className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
        >
          {PAGE_SIZE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
          <span>Orientation</span>
          <select
            value={orientation}
            onChange={(event) => setOrientation(event.target.value)}
            className="h-9 rounded-lg border border-input-border bg-background px-2 text-xs text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
          >
            <option value="portrait">Portrait</option>
            <option value="landscape">Landscape</option>
          </select>
        </label>

        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
          <span>Margins</span>
          <select
            value={margins}
            onChange={(event) => setMargins(event.target.value)}
            className="h-9 rounded-lg border border-input-border bg-background px-2 text-xs text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
          >
            <option value="normal">Normal (20 mm)</option>
            <option value="narrow">Narrow (10 mm)</option>
            <option value="none">None (0 mm)</option>
          </select>
        </label>
      </div>

      {isMarkdown && (
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
          <span>Style preset</span>
          <select
            value={preset}
            onChange={(event) => setPreset(event.target.value as MarkdownPreset)}
            className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
          >
            <option value="github">GitHub</option>
            <option value="minimal">Minimal</option>
            <option value="academic">Academic</option>
          </select>
        </label>
      )}

      <div className="flex flex-col gap-2.5 border-t border-border pt-3">
        <span className="text-xs font-semibold text-foreground">Headers &amp; footers</span>

        <label className="flex flex-col gap-1 text-xs font-medium text-muted">
          <span>Header text</span>
          <input
            type="text"
            value={headerText}
            maxLength={HEADER_FOOTER_MAX_CHARS}
            onChange={(event) => setHeaderText(event.target.value)}
            placeholder="e.g. Quarterly Report"
            className="h-9 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground placeholder:text-muted/60 focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
          />
        </label>

        <label className="flex flex-col gap-1 text-xs font-medium text-muted">
          <span>Footer text</span>
          <input
            type="text"
            value={footerText}
            maxLength={HEADER_FOOTER_MAX_CHARS}
            onChange={(event) => setFooterText(event.target.value)}
            placeholder="e.g. Confidential"
            className="h-9 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground placeholder:text-muted/60 focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
          />
        </label>

        <label className="flex cursor-pointer items-center gap-2.5 pt-0.5 text-xs font-medium text-foreground select-none">
          <input
            type="checkbox"
            checked={showPageNumbers}
            onChange={(event) => setShowPageNumbers(event.target.checked)}
            className="h-4 w-4 accent-[var(--accent-signal)]"
          />
          <span>Show page numbers</span>
        </label>

        <label className="flex cursor-pointer items-start gap-2.5 text-xs font-medium text-foreground select-none">
          <input
            type="checkbox"
            checked={allowRemoteImages}
            onChange={(event) => setAllowRemoteImages(event.target.checked)}
            className="mt-0.5 h-4 w-4 accent-[var(--accent-signal)]"
          />
          <span>
            Allow remote images
            <span className="mt-0.5 block font-normal text-muted">
              Loads public web images only and blocks private network addresses.
            </span>
          </span>
        </label>
      </div>

      {isMarkdown && (
        <>
          <span className="mt-1 text-[13px] font-semibold">02 — Source file</span>
          <ContentFileLoader
            mode={mode}
            onLoad={(file) => void loadFile(file)}
            error={loadError}
          />
          <p className="text-[10px] text-muted">
            The editor is the source of truth. Loading a file replaces its contents; Export sends
            the editor text.
          </p>
        </>
      )}
    </div>
  )

  const previewCard = (
    <div
      className={`flex min-h-[480px] min-w-0 flex-col overflow-hidden rounded-xl border border-card-border bg-surface shadow-sm ${
        !isUrlMode && sourceMode !== 'upload' && pane === 'editor' ? 'hidden lg:flex' : 'flex'
      }`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">
          Preview
        </span>
        <span data-testid="preview-meta" className="text-[10px] text-muted">
          {previewMetaText}
        </span>
      </div>
      <ErrorBoundary
        resetKeys={[deferredContent, mode, isUrlMode, pageSize, orientation, margins, preset]}
        fallbackTitle="Preview could not render"
        fallbackDescription="This document could not be previewed in your browser, but your source is still ready to export."
        fallbackNote="Click Export PDF on the left to continue without preview."
        fallbackClassName="min-h-[420px] flex-1"
      >
        <LiveHtmlPreview
          content={deferredContent}
          contentBytes={contentBytes}
          mode={mode}
          preset={preset}
          urlMode={isUrlMode}
          urlValue={url}
          pageSize={pageSize}
          orientation={orientation}
          margins={margins}
          headerText={headerText}
          footerText={footerText}
          showPageNumbers={showPageNumbers}
        />
      </ErrorBoundary>
    </div>
  )

  const editorCard = (
    <div
      className={`flex min-h-[480px] min-w-0 flex-col overflow-hidden rounded-xl border border-card-border bg-surface shadow-sm ${
        pane === 'editor' ? 'flex' : 'hidden lg:flex'
      }`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-muted">
            Editor
          </span>
          <span
            title={fileName}
            className="truncate rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted"
          >
            {fileName}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono text-[10px] tabular-nums text-muted">
            {formatBytes(contentBytes)} / {MAX_CONTENT_MB} MB
          </span>
          {(content.length > 0 || fileName !== defaultFileName) && (
            <ToolShellResetButton
              aria-label="Clear editor"
              title="Clear editor"
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
            >
              <X className="h-3 w-3" aria-hidden="true" />
              <span>Clear</span>
            </ToolShellResetButton>
          )}
        </div>
      </div>
      <textarea
        aria-label={isMarkdown ? 'Markdown source' : 'HTML source'}
        value={content}
        onChange={(event) => setContent(event.target.value)}
        placeholder={
          isMarkdown
            ? '# Start writing Markdown\n\n- [ ] a task\n\n| Column | Value |\n| --- | --- |\n| A | 1 |'
            : '<!doctype html>\n<html>\n  <body>\n    <h1>Hello</h1>\n  </body>\n</html>'
        }
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className="min-h-[420px] flex-1 resize-none bg-background p-3 font-mono text-xs leading-relaxed text-foreground focus:outline-none"
      />
    </div>
  )

  const sourceTabs = !isMarkdown ? (
    <div
      role="tablist"
      aria-label="HTML source mode"
      className="inline-flex flex-wrap rounded-lg border border-border bg-background p-0.5 font-sans"
    >
      {(
        [
          { id: 'url', label: 'URL' },
          { id: 'html', label: 'HTML Editor' },
          { id: 'upload', label: 'Upload File' },
        ] as const
      ).map((tab) => {
        const selected = sourceMode === tab.id
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => {
              setSourceMode(tab.id)
              setLoadError(null)
            }}
            className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              selected
                ? 'bg-surface-2 text-foreground shadow-xs'
                : 'text-muted hover:text-foreground'
            }`}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  ) : undefined

  const workspace = (
    <div className="flex min-w-0 flex-col gap-3">
      {isUrlMode && (
        <div className="flex flex-col gap-1.5">
          <div className="relative flex items-center">
            <Lock
              className="pointer-events-none absolute left-3 h-4 w-4 text-muted"
              aria-hidden="true"
            />
            <input
              type="url"
              aria-label="Webpage URL"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://docs.example.com/architecture-guide"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              className="h-10 w-full rounded-lg border border-input-border bg-background pl-9 pr-8 font-mono text-xs text-foreground placeholder:text-muted/60 focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
            />
            {url.length > 0 && (
              <button
                type="button"
                onClick={() => setUrl('')}
                aria-label="Clear URL"
                className="absolute right-2 inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          <p className="text-[11px] text-muted">
            Fetches static public HTML safely. Scripts are disabled and private network addresses
            are blocked.
          </p>
        </div>
      )}

      {!isMarkdown && sourceMode === 'upload' && (
        <ContentFileLoader mode="html" onLoad={(file) => void loadFile(file)} error={loadError} />
      )}

      {(isMarkdown || sourceMode === 'html') && (
        <>
          <div className="flex gap-1 rounded-xl border border-border bg-surface p-1 lg:hidden">
            <button
              type="button"
              aria-pressed={pane === 'editor'}
              onClick={() => setPane('editor')}
              className={`inline-flex h-8 flex-1 items-center justify-center rounded-lg text-xs font-semibold ${
                pane === 'editor' ? 'bg-surface-2 text-foreground' : 'text-muted'
              }`}
            >
              Editor
            </button>
            <button
              type="button"
              aria-pressed={pane === 'preview'}
              onClick={() => setPane('preview')}
              className={`inline-flex h-8 flex-1 items-center justify-center rounded-lg text-xs font-semibold ${
                pane === 'preview' ? 'bg-surface-2 text-foreground' : 'text-muted'
              }`}
            >
              Preview
            </button>
          </div>
          <div className="grid min-w-0 gap-3 lg:grid-cols-2">
            {editorCard}
            {previewCard}
          </div>
        </>
      )}

      {!isMarkdown && (sourceMode === 'url' || sourceMode === 'upload') && previewCard}

      <p className="text-[10px] text-muted">
        Live preview disables scripts for safety. The downloaded PDF is generated on the server for
        accurate page layout.
      </p>
    </div>
  )

  const Icon = isMarkdown ? FileCode2 : Globe

  return (
    <>
      <ToolShell
        icon={<Icon className="h-5 w-5" />}
        title={title}
        subtitle={subtitle}
        editorMode
        accept={
          isMarkdown
            ? { 'text/markdown': ['.md', '.markdown'], 'text/plain': ['.txt'] }
            : { 'text/html': ['.html', '.htm'] }
        }
        onFileAccepted={(file) => void loadFile(file)}
        onReset={handleReset}
        onRetry={job.reset}
        hasUnsavedChanges={
          !job.isDone &&
          (content.trim().length > 0 || url.trim().length > 0 || fileName !== defaultFileName)
        }
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Export PDF"
        submitDisabled={!canSubmit || job.isSubmitting}
        submitHint={
          isUrlMode
            ? 'Public http(s) webpages only. Scripts do not execute during capture.'
            : contentTooLarge
              ? `The editor is over the ${MAX_CONTENT_MB} MB limit.`
              : 'Remote images are off by default; enable them in the layout panel.'
        }
        validationError={
          urlValidationError ??
          loadError ??
          (!isUrlMode && contentTooLarge
            ? `Content is over the ${MAX_CONTENT_MB} MB limit. Shorten it before exporting.`
            : null)
        }
        busyMessage="Creating your PDF..."
        doneTitle="PDF ready!"
        doneBody="Your document is ready. Download it and check the page breaks before sharing."
        downloadLabel="Download PDF"
        doneActions={<PreviewAction onClick={() => setPreviewOpen(true)} />}
        errorTitle="Export failed"
        mobileSettingsLabel="Layout"
        settings={settings}
        preview={{
          title: isMarkdown ? '03 - Editor & preview' : '02 — Source & preview',
          aside: sourceTabs,
          children: workspace,
        }}
        escapeClears={false}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={previewOpen}
          onClose={() => setPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={job.fileName ?? 'document.pdf'}
        />
      )}
    </>
  )
}
