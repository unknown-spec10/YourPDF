'use client'

import { useCallback, useDeferredValue, useMemo, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import { FileCode2, Globe, UploadCloud, X } from 'lucide-react'
import { marked } from 'marked'

import ErrorBoundary from '@/components/ErrorBoundary'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { MAX_CONTENT_BYTES, MAX_CONTENT_MB } from '@/lib/limits'

const PREVIEW_MAX_BYTES = 500 * 1024
const PREVIEW_CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline';\">"

const PREVIEW_CSS = `
html, body { margin: 0; padding: 0; background: #fff; color: #1f2328; }
body {
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI",
    "Noto Sans Devanagari", "Noto Sans Bengali", "Lohit Devanagari", "Lohit Bengali",
    Arial, sans-serif;
  font-size: 14px;
  line-height: 1.55;
  padding: 20px;
}
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.1em 0 0.45em; }
h1 { font-size: 2em; }
h2 { font-size: 1.5em; }
h3 { font-size: 1.25em; }
p { margin: 0 0 0.75em; }
a { color: #0969da; text-decoration: underline; }
img { max-width: 100%; height: auto; }
pre, code { white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; }
pre { padding: 12px; background: #f6f8fa; border: 1px solid #d0d7de; border-radius: 6px; }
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

type Mode = 'markdown' | 'html'
type Pane = 'editor' | 'preview'

interface WebToPdfWorkspaceProps {
  mode: Mode
}

interface SubmitArgs {
  content: string
  page_size: string
  orientation: string
  margins: string
  preset: string
  allow_remote_images: boolean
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
        <UploadCloud className="h-3.5 w-3.5" />
        {label}
      </button>
      <p className="mt-1.5 text-[10px] text-muted">
        or drop a {isMarkdown ? '.md' : '.html'} file here · max {MAX_CONTENT_MB} MB
      </p>
      {error && <p className="mt-1.5 text-[10px] font-medium text-danger">{error}</p>}
    </div>
  )
}

function buildPreview(content: string, mode: Mode): string {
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
  return `<!doctype html><html><head>${PREVIEW_CSP}<style>${PREVIEW_CSS}</style></head><body>${safe}</body></html>`
}

function pausedPreview(): string {
  return `<!doctype html><html><head>${PREVIEW_CSP}<style>${PREVIEW_CSS}</style></head><body><p style="color:#57606a">Preview paused for documents over 500 KB. Export still renders the full document.</p></body></html>`
}

function LiveHtmlPreview({
  content,
  contentBytes,
  mode,
}: {
  content: string
  contentBytes: number
  mode: Mode
}) {
  const previewDoc = useMemo(
    () =>
      contentBytes > PREVIEW_MAX_BYTES
        ? pausedPreview()
        : buildPreview(content, mode),
    [contentBytes, content, mode],
  )

  return (
    <iframe
      title="Live preview"
      sandbox=""
      data-scrollable-preview
      srcDoc={previewDoc}
      className="min-h-[420px] w-full flex-1 border-0 bg-white"
    />
  )
}

export default function WebToPdfWorkspace({ mode }: WebToPdfWorkspaceProps) {
  const isMarkdown = mode === 'markdown'
  const defaultFileName = isMarkdown ? 'document.md' : 'document.html'
  const [content, setContent] = useState('')
  const [fileName, setFileName] = useState(defaultFileName)
  const [pageSize, setPageSize] = useState('A4')
  const [orientation, setOrientation] = useState('portrait')
  const [margins, setMargins] = useState('normal')
  const [preset, setPreset] = useState('github')
  const [allowRemoteImages, setAllowRemoteImages] = useState(false)
  const [pane, setPane] = useState<Pane>('editor')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  const submitter = useCallback(
    (args: SubmitArgs) => {
      const form = new FormData()
      form.append('content', args.content)
      form.append('page_size', args.page_size)
      form.append('orientation', args.orientation)
      form.append('margins', args.margins)
      if (mode === 'markdown') form.append('preset', args.preset)
      form.append('allow_remote_images', String(args.allow_remote_images))
      return submitJob(
        mode === 'markdown' ? '/api/v1/markdown-to-pdf' : '/api/v1/html-to-pdf',
        form,
      )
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
      // "Start over" after a successful export returns to the editor without deleting the
      // user's document.
      setPane('editor')
      setPreviewOpen(false)
      job.reset()
      return
    }
    setContent('')
    setFileName(defaultFileName)
    setLoadError(null)
    setPane('editor')
    setPreviewOpen(false)
    job.reset()
  }

  const handleSubmit = () => {
    if (!content.trim() || contentTooLarge) return
    void job.submit({
      content,
      page_size: pageSize,
      orientation,
      margins,
      preset,
      allow_remote_images: allowRemoteImages,
    })
  }

  const title = isMarkdown ? 'Markdown to PDF' : 'HTML to PDF'
  const subtitle = isMarkdown
    ? 'Write or paste Markdown and export a clean, print-ready PDF.'
    : 'Paste HTML and export it as a PDF with sanitized markup and print CSS.'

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
          <option value="A4">A4</option>
          <option value="Letter">Letter</option>
        </select>
      </label>

      <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
        <span>Orientation</span>
        <select
          value={orientation}
          onChange={(event) => setOrientation(event.target.value)}
          className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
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
          className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
        >
          <option value="normal">Normal (20 mm)</option>
          <option value="narrow">Narrow (10 mm)</option>
          <option value="none">None (0 mm)</option>
        </select>
      </label>

      {isMarkdown && (
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
          <span>Style preset</span>
          <select
            value={preset}
            onChange={(event) => setPreset(event.target.value)}
            className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
          >
            <option value="github">GitHub</option>
            <option value="minimal">Minimal</option>
            <option value="academic">Academic</option>
          </select>
        </label>
      )}

      <label className="flex items-start justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2.5 text-xs font-medium">
        <span>
          Allow remote images
          <span className="mt-0.5 block font-normal text-muted">
            Keep this off to block external web images. Turning it on loads public web images
            only and blocks private network addresses.
          </span>
        </span>
        <input
          type="checkbox"
          checked={allowRemoteImages}
          onChange={(event) => setAllowRemoteImages(event.target.checked)}
          className="mt-0.5 h-4 w-4 accent-[var(--accent-signal)]"
        />
      </label>

      <span className="mt-1 text-[13px] font-semibold">02 — Source file</span>
      <ContentFileLoader
        mode={mode}
        onLoad={(file) => void loadFile(file)}
        error={loadError}
      />
      <p className="text-[10px] text-muted">
        The editor is the source of truth. Loading a file replaces its contents; Export
        sends the editor text.
      </p>
    </div>
  )

  const workspace = (
    <div className="flex min-w-0 flex-col gap-3">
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
                <button
                  type="button"
                  onClick={handleReset}
                  aria-label="Clear editor"
                  title="Clear editor"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                  <span>Clear</span>
                </button>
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

        <div
          className={`flex min-h-[480px] min-w-0 flex-col overflow-hidden rounded-xl border border-card-border bg-surface shadow-sm ${
            pane === 'preview' ? 'flex' : 'hidden lg:flex'
          }`}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">
              Preview
            </span>
            <span className="text-[10px] text-muted">Safe preview · scripts off</span>
          </div>
          <ErrorBoundary
            resetKeys={[deferredContent, mode]}
            fallbackTitle="Preview could not render"
            fallbackDescription="This document could not be previewed in your browser, but your editor content is still ready to export."
            fallbackNote="Click Export PDF on the left to continue without preview."
            fallbackClassName="min-h-[420px] flex-1"
          >
            <LiveHtmlPreview
              content={deferredContent}
              contentBytes={contentBytes}
              mode={mode}
            />
          </ErrorBoundary>
        </div>
      </div>

      <p className="text-[10px] text-muted">
        Live preview disables scripts for safety. The downloaded PDF is generated on the server
        for accurate page layout.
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
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Export PDF"
        submitDisabled={!content.trim() || contentTooLarge || job.isSubmitting}
        submitHint={
          contentTooLarge
            ? `The editor is over the ${MAX_CONTENT_MB} MB limit.`
            : 'Remote images are off by default; enable them in the layout panel.'
        }
        validationError={
          loadError ??
          (contentTooLarge ? `Content is over the ${MAX_CONTENT_MB} MB limit. Shorten it before exporting.` : null)
        }
        busyMessage="Creating your PDF..."
        doneTitle="PDF ready!"
        doneBody="Your document is ready. Download it and check the page breaks before sharing."
        downloadLabel="Download PDF"
        doneActions={<PreviewAction onClick={() => setPreviewOpen(true)} />}
        errorTitle="Export failed"
        settings={settings}
        preview={{ title: '03 - Editor & preview', children: workspace }}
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
