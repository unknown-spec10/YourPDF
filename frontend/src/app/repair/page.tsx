'use client'

import { useCallback, useState } from 'react'
import { FileText, Wrench } from 'lucide-react'
import {
  ReturnContinueButton,
  ReturnHandoffError,
  ReturnOriginBanner,
} from '@/components/tool/ReturnHandoff'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useReturnToolHandoff } from '@/hooks/useToolHandoffs'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { formatBytes } from '@/lib/format'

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
      'Tries a standard repair first to preserve quality, then falls back to a deep page rebuild if needed.',
  },
  {
    id: 'deep',
    label: 'Deep rebuild',
    description:
      'Rebuilds every page from scratch for severely damaged files. May remove interactive features and clears digital signatures.',
  },
]

const repairSubmitter = ({ file, mode }: RepairArgs) =>
  submitJob('/api/v1/repair', buildSingleFileFormData(file, { mode }))

export default function RepairPage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<RepairMode>('auto')

  const job = useFileJob<RepairArgs>(repairSubmitter)

  const downloadFileName = outputFileName('repaired', file?.name)

  const {
    returnTool,
    isReturning,
    returnError,
    clearReturnError,
    clearReturnTool,
    handleReturnToTool,
  } = useReturnToolHandoff({
    excludeRoute: '/repair',
    resultBlob: job.resultBlob,
    fileName: job.fileName,
    fallbackFileName: downloadFileName,
    resultLabel: 'repaired PDF',
  })

  const handleSubmit = async () => {
    if (!file) return
    clearReturnError()
    await job.submit({ file, mode })
  }

  const handleFileAccepted = (nextFile: File) => {
    if (file) {
      clearReturnTool()
    }
    setFile(nextFile)
  }

  const handleFileUnlocked = (nextFile: File) => {
    // Inline unlock is the same logical document, so keep the return handoff context.
    setFile(nextFile)
  }

  const handleReset = () => {
    setFile(null)
    setMode('auto')
    clearReturnTool()
    job.reset()
  }

  const handleBatchModeChange = useCallback(
    (active: boolean) => {
      if (active) clearReturnTool()
    },
    [clearReturnTool],
  )

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }

  const deepRebuildUsed =
    job.noticeCode === 'REPAIR_DEEP_REBUILD' ||
    job.noticeCode === 'REPAIR_DEEP_REBUILD_SIGNATURES_INVALIDATED'

  return (
    <ToolShell
        icon={<Wrench className="h-5 w-5" />}
        title="Repair PDF"
        subtitle="Recover content and rebuild structure from damaged or corrupt PDF files."
        file={file}
        onFileAccepted={handleFileAccepted}
        onFileUnlocked={handleFileUnlocked}
        supportsBatch
        batch={{
          endpoint: '/api/v1/repair',
          buildFormData: (forFile) => buildSingleFileFormData(forFile, { mode }),
          operation: 'repaired',
        }}
        onReset={handleReset}
        onBatchModeChange={handleBatchModeChange}
        onBatchEscalate={handleBatchEscalate}
        onRetry={job.reset}
        hasUnsavedChanges={mode !== 'auto'}
        fileMeta={mode === 'deep' ? 'Deep rebuild' : 'Automatic staged repair'}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Repair PDF"
        dropzoneHint="Tries a standard repair first, then falls back to a deep page rebuild if needed."
        busyMessage={mode === 'deep' ? 'Running deep page rebuild...' : 'Repairing PDF...'}
        doneTitle="PDF Repaired!"
        doneBody={
          returnTool ? (
            <>
              {deepRebuildUsed
                ? `Your PDF was recovered using a deep page rebuild. Continue in ${returnTool.name} or download it below.`
                : `Your PDF structure has been rebuilt. Continue in ${returnTool.name} or download it below.`}
              <ReturnHandoffError error={returnError} />
            </>
          ) : deepRebuildUsed ? (
            'Your PDF was recovered using a deep page rebuild. Preview or download the repaired file below.'
          ) : (
            'Your PDF structure has been rebuilt and verified. Click below to preview or download.'
          )
        }
        downloadLabel="Download Repaired PDF"
        enablePdfPreview
        doneActions={
          returnTool && job.resultBlob ? (
            <ReturnContinueButton
              toolName={returnTool.name}
              isReturning={isReturning}
              onContinue={() => void handleReturnToTool()}
            />
          ) : undefined
        }
        errorTitle="Repair Failed"
        contextBanner={
          returnTool ? (
            <ReturnOriginBanner
              message={`Sent from ${returnTool.name} after a corrupt PDF error. Once repaired, you can continue directly in ${returnTool.name}.`}
              onChangeFile={handleReset}
            />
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
                    Standard structure repair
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
                      ? 'Deep page rebuild (selected)'
                      : 'Deep page rebuild fallback (if needed)'}
                  </span>
                </div>
              </div>
            </div>
          ),
        }}
      />
  )
}
