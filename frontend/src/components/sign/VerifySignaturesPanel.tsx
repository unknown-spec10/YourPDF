'use client'

import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
} from 'lucide-react'
import {
  type SignatureVerificationReport,
  formatUtcDate,
  formatUtcTimestamp,
} from '@/lib/signCertificate'

interface VerifySignaturesPanelProps {
  report: SignatureVerificationReport | null
  loading: boolean
  error: string | null
  onReverify: () => void
  onSwitchToCertificate: () => void
}

export default function VerifySignaturesPanel({
  report,
  loading,
  error,
  onReverify,
  onSwitchToCertificate,
}: VerifySignaturesPanelProps) {
  if (loading) {
    return (
      <div
        data-testid="verify-signatures-panel"
        className="flex flex-col items-center justify-center gap-2 rounded-xl border border-card-border bg-surface p-6 text-center"
      >
        <RefreshCw className="h-5 w-5 animate-spin text-accent-text" aria-hidden="true" />
        <p className="text-xs font-medium text-foreground">Inspecting digital signatures…</p>
        <p className="text-[11px] text-muted">
          Checking cryptographic digests, byte ranges, and certificate dates.
        </p>
      </div>
    )
  }

  if (error) {
    return (
      <div
        data-testid="verify-signatures-panel"
        className="flex flex-col gap-3 rounded-xl border border-danger/30 bg-danger-subtle p-4"
      >
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-foreground">Verification failed</p>
            <p className="mt-0.5 text-xs text-muted">{error}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onReverify}
          className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-card-border bg-surface px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-2"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Try again</span>
        </button>
      </div>
    )
  }

  if (!report || !report.signed || report.signatures.length === 0) {
    return (
      <div
        data-testid="verify-signatures-panel"
        className="flex flex-col gap-3 rounded-xl border border-card-border bg-surface p-4"
      >
        <div className="flex items-start gap-2.5">
          <ShieldOff className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
          <div>
            <p className="text-xs font-semibold text-foreground">No digital signatures found</p>
            <p className="mt-0.5 text-xs text-muted">
              This PDF does not contain any embedded cryptographic signatures.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onSwitchToCertificate}
          className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-accent bg-accent/15 px-3 py-1.5 text-xs font-medium text-accent-text transition-colors hover:bg-accent/20"
        >
          <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Sign with Digital Certificate</span>
        </button>
      </div>
    )
  }

  return (
    <div data-testid="verify-signatures-panel" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2 rounded-xl border border-card-border bg-surface px-3.5 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          {report.all_valid ? (
            <ShieldCheck className="h-4 w-4 shrink-0 text-success" aria-hidden="true" />
          ) : (
            <ShieldAlert className="h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
          )}
          <span className="truncate text-xs font-semibold text-foreground">
            {report.summary}
          </span>
        </div>
        <button
          type="button"
          onClick={onReverify}
          aria-label="Re-verify signatures"
          className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-card-border bg-surface-2 text-muted transition-colors hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <ul className="flex flex-col gap-2.5">
        {report.signatures.map((sig, index) => {
          const isValid = sig.status === 'valid'
          const isWarning = sig.status === 'warning'
          return (
            <li
              key={`${sig.field_name}-${index}`}
              className="flex flex-col gap-2 rounded-xl border border-card-border bg-surface p-3.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-foreground">
                    {sig.signer_name}
                  </p>
                  <p className="truncate text-[11px] text-muted">Issued by {sig.issuer}</p>
                </div>
                <span
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                    isValid
                      ? 'bg-success-subtle text-success'
                      : isWarning
                        ? 'bg-warning-subtle text-warning'
                        : 'bg-danger-subtle text-danger'
                  }`}
                >
                  {isValid ? (
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  )}
                  <span>{isValid ? 'Valid' : isWarning ? 'Warning' : 'Invalid'}</span>
                </span>
              </div>

              <p className="text-[11px] leading-snug text-muted">{sig.summary}</p>

              <dl className="grid grid-cols-1 gap-1.5 border-t border-border pt-2 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Signed</dt>
                  <dd className="font-mono tabular-nums text-foreground">
                    {formatUtcTimestamp(sig.signing_time)}
                  </dd>
                </div>
                {sig.has_timestamp && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="inline-flex items-center gap-1 text-muted">
                      <Clock className="h-3 w-3" aria-hidden="true" />
                      <span>Timestamp (RFC 3161)</span>
                    </dt>
                    <dd className="font-mono tabular-nums text-foreground">
                      {formatUtcTimestamp(sig.timestamp_time)}
                    </dd>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Integrity</dt>
                  <dd
                    className={`font-medium ${
                      sig.integrity_intact && !sig.modified_after_signing
                        ? 'text-success'
                        : 'text-danger'
                    }`}
                  >
                    {sig.integrity_intact && !sig.modified_after_signing
                      ? 'Document unchanged'
                      : 'Modified after signing'}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Certificate validity</dt>
                  <dd className="font-mono tabular-nums text-foreground">
                    {formatUtcDate(sig.valid_from)} – {formatUtcDate(sig.valid_to)}
                  </dd>
                </div>
                {sig.reason && (
                  <div className="flex items-start justify-between gap-2">
                    <dt className="shrink-0 text-muted">Reason</dt>
                    <dd className="text-right text-foreground">{sig.reason}</dd>
                  </div>
                )}
                {sig.location && (
                  <div className="flex items-start justify-between gap-2">
                    <dt className="shrink-0 text-muted">Location</dt>
                    <dd className="text-right text-foreground">{sig.location}</dd>
                  </div>
                )}
                {sig.contact_info && (
                  <div className="flex items-start justify-between gap-2">
                    <dt className="shrink-0 text-muted">Contact</dt>
                    <dd className="text-right text-foreground">{sig.contact_info}</dd>
                  </div>
                )}
              </dl>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
