'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowRight, FileText, Info, Wrench } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { handoffResultFile } from '@/lib/chainHandoff'
import { outputFileName } from '@/lib/filenames'
import { formatBytes } from '@/lib/format'
import { MAX_FILE_SIZE_MB } from '@/lib/limits'
import { resolveReturnTool, type Tool } from '@/lib/tools'

type RepairMode = 'auto' | 'deep'
type RepairArgs = { file: File; mode: RepairMode }

const REPAIR_STRATEGIES: ReadonlyArray<{
  id: RepairMode
  label: string
  description: string
}> = [
  {
    id: 'auto',
    label: 'Automatic (recommended)',
    description:
      'Tries lossless structural rebuild first, then falls back to deep Ghostscript rebuild if needed.',
  },
  {
    id: 'deep',
    label: 'Deep rebuild',
    description:
      'Reconstructs pages with Ghostscript for severely damaged files. Re-encodes streams and invalidates digital signatures.',
  },
]

const repairSubmitter = ({ file, mode }: RepairArgs) =>
  submitJob('/api/v1/repair', buildSingleFileFormData(file, { mode }))

export default function RepairPage() {
  const router = useRouter()
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<RepairMode>('auto')
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const [returnTool, setReturnTool] = useState<Tool | null>(null)
  const [isReturning, setIsReturning] = useState(false)
  const [returnError, setReturnError] = useState<string | null>(null)

  const job = useFileJob<RepairArgs>(repairSubmitter)

  useEffect(() => {
    const syncReturnTo = () => {
      const raw = new URLSearchParams(window.location.search).get('returnTo')
      setReturnTool(resolveReturnTool(raw, '/repair'))
    }
    syncReturnTo()
    window.addEventListener('popstate', syncReturnTo)
    return () => window.removeEventListener('popstate', syncReturnTo)
  }, [])

  const downloadFileName = outputFileName('repaired', file?.name)

  const handleSubmit = async () => {
    if (!file) return
    setReturnError(null)
    await job.submit({ file, mode })
  }

  const handleReturnToTool = async () => {
    if (!returnTool || !job.resultBlob) return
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
          `This repaired PDF is too large for automatic handoff (${MAX_FILE_SIZE_MB} MB limit) — download it and open ${returnTool.name} manually.`,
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

  const handleReset = () => {
    setFile(null)
    setIsPreviewOpen(false)
    setReturnError(null)
    job.reset()
  }

  const deepRebuildUsed =
    job.noticeCode === 'REPAIR_DEEP_REBUILD' ||
    job.noticeCode === 'REPAIR_DEEP_REBUILD_SIGNATURES_INVALIDATED'

  return (
    <>
      <ToolShell
        icon={<Wrench className="h-5 w-5" />}
        title="Repair PDF"
        subtitle="Recover content and rebuild structure from damaged or corrupt PDF files."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/repair',
          buildFormData: (forFile) => buildSingleFileFormData(forFile, { mode }),
          operation: 'repaired',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={mode === 'deep' ? 'Deep rebuild' : 'Automatic staged repair'}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Repair PDF"
        dropzoneHint="Tries a lossless structural rebuild first, then falls back to a deep Ghostscript rebuild if needed."
        busyMessage={
          mode === 'deep' ? 'Running deep Ghostscript rebuild...' : 'Repairing PDF structure...'
        }
        doneTitle="PDF Repaired!"
        doneBody={
          returnTool ? (
            <>
              {deepRebuildUsed
                ? `Your PDF was recovered using deep Ghostscript reconstruction. Continue in ${returnTool.name} or download it below.`
                : `Your PDF structure has been rebuilt. Continue in ${returnTool.name} or download it below.`}
              {returnError ? (
                <span role="alert" className="mt-2 block text-xs font-medium text-danger">
                  {returnError}
                </span>
              ) : null}
            </>
          ) : deepRebuildUsed ? (
            'Your PDF was recovered using deep Ghostscript reconstruction. Preview or download the repaired file below.'
          ) : (
            'Your PDF structure has been rebuilt and verified. Click below to preview or download.'
          )
        }
        downloadLabel="Download Repaired PDF"
        doneActions={
          <>
            {returnTool && job.resultBlob && (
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
            )}
            <PreviewAction onClick={() => setIsPreviewOpen(true)} />
          </>
        }
        errorTitle="Repair Failed"
        contextBanner={
          returnTool ? (
            <div className="w-full rounded-xl border border-card-border bg-surface px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-muted shadow-sm">
              <div className="flex items-center gap-2.5 min-w-0">
                <Info className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                <span>
                  Sent from {returnTool.name} after a corrupt PDF error. Once repaired, you can
                  continue directly in {returnTool.name}.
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
          <div className="flex flex-col gap-3">
            <span className="text-[13px] font-semibold">01 — Repair strategy</span>
            <div
              role="radiogroup"
              aria-label="Repair strategy"
              className="flex flex-col gap-2.5"
            >
              {REPAIR_STRATEGIES.map((strategy) => {
                const selected = mode === strategy.id
                return (
                  <button
                    key={strategy.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setMode(strategy.id)}
                    className={`w-full text-left rounded-xl border p-3.5 flex items-start gap-3 transition-colors cursor-pointer ${
                      selected
                        ? 'border-accent bg-surface shadow-sm'
                        : 'border-border bg-surface/60 hover:border-input-border hover:bg-surface'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                        selected
                          ? 'border-accent bg-accent'
                          : 'border-input-border bg-background'
                      }`}
                    >
                      {selected ? (
                        <span className="h-1.5 w-1.5 rounded-full bg-accent-foreground" />
                      ) : null}
                    </span>
                    <span className="flex flex-col gap-1 min-w-0">
                      <span className="text-sm font-semibold text-foreground leading-snug">
                        {strategy.label}
                      </span>
                      <span className="text-xs text-muted leading-relaxed">
                        {strategy.description}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        }
        preview={{
          title: '02 — File status',
          aside: 'ready',
          children: (
            <div className="rounded-lg border border-border bg-background p-4 flex flex-col gap-4">
              <div className="flex items-center gap-3 pb-3.5 border-b border-border">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-accent">
                  <FileText className="h-4 w-4" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-xs font-medium text-foreground">
                    {file?.name ?? 'document.pdf'}
                  </p>
                  <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted">
                    {file ? formatBytes(file.size) : '0 B'}
                  </p>
                </div>
              </div>
              <div className="flex flex-col gap-2.5">
                <div className="flex items-start gap-3">
                  <span
                    className={`shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] ${
                      mode === 'auto' ? 'text-accent-text' : 'text-muted line-through opacity-60'
                    }`}
                  >
                    01
                  </span>
                  <span
                    className={`pt-0.5 text-xs ${
                      mode === 'auto' ? 'text-muted' : 'text-muted/60 line-through'
                    }`}
                  >
                    Lossless structure rebuild (xref &amp; trailer)
                  </span>
                </div>
                <div className="flex items-start gap-3">
                  <span
                    className={`shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] ${
                      mode === 'deep' ? 'text-accent-text' : 'text-muted'
                    }`}
                  >
                    02
                  </span>
                  <span className="pt-0.5 text-xs text-muted">
                    {mode === 'deep'
                      ? 'Deep Ghostscript page rebuild (forced)'
                      : 'Ghostscript fallback (if needed)'}
                  </span>
                </div>
              </div>
            </div>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={downloadFileName}
        />
      )}
    </>
  )
}
