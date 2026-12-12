'use client'

import { useDeferredValue, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { FileText, Settings, RefreshCw, Copy, Check, Search } from 'lucide-react'
import ToolShell from '@/components/tool/ToolShell'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import FormField from '@/components/tool/FormField'
import DisclosureSection from '@/components/tool/DisclosureSection'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { stashFile } from '@/lib/handoff'

type ExtractTextArgs = { file: File; export_txt: boolean }

const extractTextSubmitter = ({ file, export_txt }: ExtractTextArgs) =>
  submitJob('/api/v1/extract-text', buildSingleFileFormData(file, { export_txt }))

const HIGHLIGHT_LIMIT = 200
const NO_TEXT_SENTINEL = 'No text could be extracted from this document.'

export default function ExtractTextPage() {
  const router = useRouter()
  const [file, setFile] = useState<File | null>(null)
  const [exportTxt, setExportTxt] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(true)

  // Text display states
  const [copied, setCopied] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')

  const fileUrl = useObjectUrl(file)

  const job = useFileJob<ExtractTextArgs>(extractTextSubmitter)

  // Derived, not copied into state: a failed re-submit clears `job.data`, and a local copy
  // would keep showing the previous document's text.
  const extractedText =
    typeof job.data?.text === 'string'
      ? job.data.text
      : typeof job.data?.extracted_text === 'string'
        ? job.data.extracted_text
        : ''

  // The backend returns a sentence explaining that no text was found. Counting its words as
  // "extracted content" produced 8 words / 46 characters for a scan. Treat it as a zero result.
  const hasText = extractedText.trim().length > 0 && extractedText.trim() !== NO_TEXT_SENTINEL

  const handleOcrHandoff = async () => {
    if (!file) return
    await stashFile('/ocr', file)
    router.push('/ocr')
  }

  const handleSubmit = async () => {
    if (!file) return
    await job.submit({ file, export_txt: exportTxt })
  }

  const handleReset = () => {
    setFile(null)
    job.reset()
    setSearchQuery('')
  }

  const handleCopy = () => {
    if (!extractedText) return
    navigator.clipboard.writeText(extractedText)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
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

  const textResult =
    job.isDone && !exportTxt ? (
      hasText ? (
        <div className="mx-auto w-full max-w-[1400px] min-w-0 text-left">
          <div className="min-w-0 rounded-xl border border-card-border bg-surface shadow-sm overflow-hidden">
            <div className="flex items-center justify-between gap-3 min-w-0 px-3.5 sm:px-4 py-3 border-b border-border">
              <div className="min-w-0">
                <h2 className="text-[13px] font-semibold truncate">Extracted Content</h2>
                <p className="text-[11px] font-mono tabular-nums text-muted mt-0.5">
                  {wordCount.toLocaleString()} words &bull; {charCount.toLocaleString()} characters
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  onClick={handleCopy}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold hover:bg-surface-2 transition-colors cursor-pointer"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-success" />
                      <span className="text-success">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5 text-muted" />
                      <span>Copy Text</span>
                    </>
                  )}
                </button>
                <button
                  onClick={handleReset}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-semibold hover:bg-surface-2 transition-colors cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5 text-muted" />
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
        <div className="mx-auto w-full max-w-xl min-w-0">
          <div className="flex w-full min-w-0 flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-surface p-6 text-center">
            <p className="text-sm font-semibold">No text found</p>
            <p className="max-w-[40ch] text-xs leading-relaxed text-muted">
              This PDF has no selectable text (it may be scanned images). Try OCR to make it
              searchable, or try another file.
            </p>
            <button
              onClick={() => void handleOcrHandoff()}
              className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover cursor-pointer"
            >
              <FileText className="h-4 w-4" />
              <span>Run OCR first</span>
            </button>
            <button
              onClick={handleReset}
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-semibold transition-colors hover:bg-surface-2 cursor-pointer"
            >
              <RefreshCw className="h-4 w-4 text-muted" />
              <span>Try Another File</span>
            </button>
          </div>
        </div>
      )
    ) : undefined

  return (
    <>
      <LiveStatusRegion politeness="polite" message={copied ? 'Text copied to clipboard' : ''} />
      <ToolShell
        icon={<FileText className="h-5 w-5" />}
        title="Extract Text"
        subtitle="Extract text content from PDF files and download as txt or view instantly."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/extract-text',
          buildFormData: (forFile) => buildSingleFileFormData(forFile, { export_txt: true }),
          // extract-text is a light-lane route server-side; batch always downloads TXT.
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'extracted',
          jsonName: (forFile) => outputFileName('extracted', forFile.name, '.txt'),
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={exportTxt ? 'download as TXT' : 'view in browser'}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Extract Text"
        dropzoneHint="View text in the browser with word counts, or download it directly as a .txt file."
        busyMessage="Extracting PDF text content..."
        doneTitle="Text Extracted!"
        doneBody="Your extracted text file (.txt) is ready. Click below to download."
        doneContent={textResult}
        downloadLabel="Download TXT File"
        errorTitle="Extraction Failed"
        settings={
          <DisclosureSection
            open={showAdvanced}
            onToggle={() => setShowAdvanced(!showAdvanced)}
            label="01 — Extraction settings"
            icon={<Settings className="h-4 w-4" aria-hidden="true" />}
            panelClassName="mt-2.5 flex flex-col gap-2.5"
          >
            <SegmentedControl
              ariaLabel="Extraction output mode"
              options={[
                {
                  value: 'view',
                  label: 'View in Browser',
                  description: 'Read & copy text directly',
                },
                {
                  value: 'txt',
                  label: 'Download as TXT',
                  description: 'Save text as a .txt file',
                },
              ]}
              value={exportTxt ? 'txt' : 'view'}
              onChange={(next) => setExportTxt(next === 'txt')}
              groupClassName="grid grid-cols-2 lg:grid-cols-1 gap-2"
              optionClassName={(selected) =>
                `px-3 py-2.5 rounded-lg border text-left transition-colors cursor-pointer ${
                  selected
                    ? 'border-accent bg-accent/10 text-foreground'
                    : 'border-border hover:border-accent/50'
                }`
              }
              optionLabelClassName="block text-[13px] font-semibold"
              descriptionClassName="block text-xs text-muted font-normal mt-0.5"
            />
          </DisclosureSection>
        }
        preview={{
          title: '02 — Source preview',
          aside: 'page 1',
          children: (
            <ScrollableRegion variant="pdf" aria-label="Source document preview">
              <PdfFirstPage url={fileUrl} />
              <p className="mt-2.5 text-center text-xs text-muted">
                {exportTxt ? 'Output downloads as a .txt file.' : 'Output renders as searchable text after extraction.'}
              </p>
            </ScrollableRegion>
          ),
        }}
      />
    </>
  )
}
