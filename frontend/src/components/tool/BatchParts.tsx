'use client'

import { FileArchive, FileText, Loader2, Play, RefreshCw, Trash2, X, Download } from 'lucide-react'
import type { ReactNode } from 'react'

import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import type { BatchItem, BatchItemStatus, BatchSummary } from '@/hooks/useBatchJob'
import { formatBytes } from '@/lib/format'

/**
 * Batch queue chrome — the status pill, one row, and the toolbar.
 *
 * Split out of `ToolShell` so the shell is layout and state, not four hundred lines of queue
 * markup.
 */

const STATUS_COPY: Record<BatchItemStatus, string> = {
  queued: 'Queued',
  processing: 'Processing',
  done: 'Done',
  error: 'Error',
  cancelled: 'Cancelled',
}

const STATUS_STYLES: Record<BatchItemStatus, string> = {
  queued: 'border-border bg-surface-2 text-muted',
  processing: 'border-accent/40 bg-accent-subtle text-accent',
  done: 'border-success/40 bg-success-subtle text-success',
  error: 'border-danger/40 bg-danger-subtle text-danger',
  cancelled: 'border-border bg-background text-muted',
}

function BatchStatusPill({ status }: { status: BatchItemStatus }) {
  return (
    <span
      className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${STATUS_STYLES[status]}`}
    >
      {STATUS_COPY[status]}
    </span>
  )
}

export function BatchItemRow({
  item,
  onRemove,
}: {
  item: BatchItem
  onRemove: (id: string) => void
}) {
  return (
    <li className="rounded-xl border border-border bg-background px-3 py-2.5">
      <div className="flex items-center gap-2">
        <FileText className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-xs font-semibold">{item.file.name}</span>
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted">
          {formatBytes(item.file.size)}
        </span>
        <BatchStatusPill status={item.status} />
        {item.status === 'done' && item.downloadUrl ? (
          <a
            href={item.downloadUrl}
            download={item.downloadName ?? undefined}
            aria-label={`Download ${item.downloadName ?? item.file.name}`}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border text-muted transition-colors hover:border-accent/50 hover:bg-surface-2 hover:text-accent"
          >
            <Download className="h-3.5 w-3.5" />
          </a>
        ) : null}
        <button
          type="button"
          onClick={() => onRemove(item.id)}
          disabled={item.status === 'processing'}
          aria-label={`Remove ${item.file.name}`}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border text-muted transition-colors hover:border-danger/40 hover:bg-danger-subtle hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
        >
          {item.status === 'processing' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>
      {item.error ? (
        <p className="mt-1.5 rounded-lg border border-danger/30 bg-danger-subtle px-2 py-1.5 text-[11px] leading-relaxed text-danger">
          {item.error}
        </p>
      ) : item.notice ? (
        <p className="mt-1.5 rounded-lg border border-warning/30 bg-warning-subtle px-2 py-1.5 text-[11px] leading-relaxed text-warning">
          {item.notice}
        </p>
      ) : null}
    </li>
  )
}

export function BatchToolbar({
  summary,
  noticeCount = 0,
  isRunning,
  isZipping = false,
  canStart,
  disabledReason,
  onStart,
  onCancel,
  onRetryFailed,
  onDownloadAll,
  onClear,
}: {
  summary: BatchSummary
  noticeCount?: number
  isRunning: boolean
  isZipping?: boolean
  canStart: boolean
  disabledReason?: ReactNode
  onStart: () => void
  onCancel: () => void
  onRetryFailed: () => void
  onDownloadAll: () => void
  onClear: () => void
}) {
  const completed = summary.done + summary.failed
  const remaining = summary.total - completed
  const summaryAnnouncement = `${summary.done} of ${summary.total} files complete${
    summary.failed ? `, ${summary.failed} failed` : ''
  }${summary.cancelled ? `, ${summary.cancelled} cancelled` : ''}${
    noticeCount ? `, ${noticeCount} with notices` : ''
  }.`
  const runnable = summary.queued + summary.cancelled
  const statusLabel =
    summary.processing > 0
      ? `${summary.processing} processing`
      : summary.cancelled > 0
        ? `${summary.cancelled} cancelled`
        : `${remaining} remaining`
  const actionLabel =
    runnable === 0
      ? 'Process'
      : `${summary.cancelled > 0 ? 'Resume' : 'Process'} ${runnable} file${runnable === 1 ? '' : 's'}`

  return (
    <div className="rounded-xl border border-card-border bg-surface p-3 shadow-sm">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-3">
            <p className="text-[13px] font-semibold">
              {completed} / {summary.total} completed
            </p>
            <span className="font-mono text-[10px] tabular-nums text-muted">
              {statusLabel}
            </span>
          </div>
          <progress
            value={completed}
            max={summary.total || 1}
            aria-label="Batch progress"
            className="mt-1.5 h-1.5 w-full accent-[var(--accent)]"
          />
          <LiveStatusRegion politeness="polite" message={summaryAnnouncement} />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isRunning ? (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex h-8 items-center rounded-lg border border-border px-2.5 text-[11px] font-semibold hover:bg-surface-2"
            >
              Cancel
            </button>
          ) : (
            <button
              type="button"
              onClick={onStart}
              disabled={!canStart || runnable === 0}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-2.5 text-[11px] font-semibold text-accent-foreground hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              {actionLabel}
            </button>
          )}

          {!isRunning && summary.failed > 0 ? (
            <button
              type="button"
              onClick={onRetryFailed}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[11px] font-semibold hover:bg-surface-2"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry failed
            </button>
          ) : null}

          {summary.done > 0 ? (
            <button
              type="button"
              onClick={onDownloadAll}
              disabled={isZipping}
              aria-busy={isZipping}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-accent/40 bg-accent-subtle px-2.5 text-[11px] font-semibold text-accent hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isZipping ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <FileArchive className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {isZipping ? 'Creating ZIP...' : 'Download All (.zip)'}
            </button>
          ) : null}

          <button
            type="button"
            onClick={onClear}
            disabled={isRunning}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[11px] font-semibold text-muted hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Clear all
          </button>
        </div>
      </div>
      {disabledReason ? (
        <p className="mt-2 text-[11px] leading-relaxed text-warning">{disabledReason}</p>
      ) : null}
    </div>
  )
}
