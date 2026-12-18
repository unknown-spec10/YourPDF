'use client'

import { useRef, useState } from 'react'
import {
  ChevronDown,
  Eye,
  EyeOff,
  ImagePlus,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react'
import { formatBytes } from '@/lib/format'
import type { SavedAsset } from '@/lib/sign'
import {
  MAX_CERT_BYTES,
  MAX_METADATA_CHARS,
  isValidCertificateFilename,
} from '@/lib/signCertificate'

interface CertificateSignPanelProps {
  certificateFile: File | null
  onCertificateChange: (file: File | null) => void
  passphrase: string
  onPassphraseChange: (value: string) => void
  visible: boolean
  onVisibleChange: (visible: boolean) => void
  reason: string
  onReasonChange: (value: string) => void
  location: string
  onLocationChange: (value: string) => void
  contactInfo: string
  onContactInfoChange: (value: string) => void
  tsaUrl: string
  onTsaUrlChange: (value: string) => void
  savedLibrary: SavedAsset[]
  appearancePreviewUrl: string | null
  onSelectSavedGraphic: (asset: SavedAsset | null) => void
  onUploadGraphic: (file: File) => void
  onClearGraphic: () => void
  certError: string | null
  onCertError: (msg: string | null) => void
}

export default function CertificateSignPanel({
  certificateFile,
  onCertificateChange,
  passphrase,
  onPassphraseChange,
  visible,
  onVisibleChange,
  reason,
  onReasonChange,
  location,
  onLocationChange,
  contactInfo,
  onContactInfoChange,
  tsaUrl,
  onTsaUrlChange,
  savedLibrary,
  appearancePreviewUrl,
  onSelectSavedGraphic,
  onUploadGraphic,
  onClearGraphic,
  certError,
  onCertError,
}: CertificateSignPanelProps) {
  const [showPassphrase, setShowPassphrase] = useState(false)
  const certInputRef = useRef<HTMLInputElement>(null)
  const graphicInputRef = useRef<HTMLInputElement>(null)

  const handleCertFileSelected = (file: File | null) => {
    if (!file) return
    if (!isValidCertificateFilename(file.name)) {
      onCertError('Upload a PKCS#12 certificate file ending in .p12 or .pfx.')
      return
    }
    if (file.size > MAX_CERT_BYTES) {
      onCertError('Certificate file must be 5 MB or smaller.')
      return
    }
    onCertError(null)
    onCertificateChange(file)
  }

  const handleGraphicFileSelected = (file: File | null) => {
    if (!file) return
    const lower = file.name.toLowerCase()
    if (!lower.endsWith('.png') && !lower.endsWith('.jpg') && !lower.endsWith('.jpeg')) {
      onCertError('Signature graphic must be a PNG, JPG, or JPEG image.')
      return
    }
    if (file.size > MAX_CERT_BYTES) {
      onCertError('Signature graphic must be 5 MB or smaller.')
      return
    }
    onCertError(null)
    onUploadGraphic(file)
  }

  return (
    <div className="flex flex-col gap-3" data-testid="certificate-sign-panel">
      {/* 01 — Certificate */}
      <div className="flex flex-col gap-2 rounded-xl border border-card-border bg-surface p-3">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">
          01 — Certificate
        </h2>

        <input
          ref={certInputRef}
          type="file"
          accept=".p12,.pfx,application/x-pkcs12"
          aria-label="Upload PKCS#12 certificate"
          className="sr-only"
          onChange={(e) => {
            handleCertFileSelected(e.target.files?.[0] ?? null)
            e.target.value = ''
          }}
        />

        {certificateFile ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-card-border bg-surface-2 px-2.5 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0 text-accent-text" aria-hidden="true" />
              <span className="truncate text-xs font-medium text-foreground">
                {certificateFile.name}
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted">
                ({formatBytes(certificateFile.size)})
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                onCertificateChange(null)
                onCertError(null)
              }}
              aria-label="Remove certificate"
              className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-surface hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => certInputRef.current?.click()}
            className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-input-border bg-surface-2/60 px-3 py-2.5 text-xs font-medium text-foreground transition-colors hover:border-accent hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Upload className="h-4 w-4 text-accent-text" aria-hidden="true" />
            <span>Upload .p12 or .pfx certificate (max 5 MB)</span>
          </button>
        )}

        {certError && (
          <p role="alert" className="text-xs font-medium text-danger">
            {certError}
          </p>
        )}

        <div className="flex flex-col gap-1">
          <label
            htmlFor="cert-passphrase"
            className="text-xs font-medium text-muted"
          >
            Passphrase <span className="font-normal opacity-75">(optional)</span>
          </label>
          <div className="relative">
            <input
              id="cert-passphrase"
              type={showPassphrase ? 'text' : 'password'}
              value={passphrase}
              onChange={(e) => onPassphraseChange(e.target.value)}
              autoComplete="off"
              placeholder="Enter certificate passphrase"
              className="w-full rounded-lg border border-input-border bg-background px-2.5 py-1.5 pr-9 text-xs text-foreground placeholder:text-muted/60 focus:border-accent focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setShowPassphrase((v) => !v)}
              aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
              className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted transition-colors hover:text-foreground"
            >
              {showPassphrase ? (
                <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        <p className="text-[11px] leading-snug text-muted">
          Processed ephemerally and deleted immediately. Passphrases are never stored or logged.
        </p>
      </div>

      {/* 02 — Appearance & details */}
      <div className="flex flex-col gap-2 rounded-xl border border-card-border bg-surface p-3">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">
          02 — Appearance &amp; details
        </h2>

        <div
          role="group"
          aria-label="Signature visibility"
          className="grid grid-cols-2 rounded-lg border border-card-border bg-background p-0.5"
        >
          <button
            type="button"
            aria-pressed={visible}
            onClick={() => onVisibleChange(true)}
            className={`cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors ${
              visible
                ? 'bg-surface-2 text-foreground shadow-xs'
                : 'text-muted hover:text-foreground'
            }`}
          >
            Visible on page
          </button>
          <button
            type="button"
            aria-pressed={!visible}
            onClick={() => onVisibleChange(false)}
            className={`cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors ${
              !visible
                ? 'bg-surface-2 text-foreground shadow-xs'
                : 'text-muted hover:text-foreground'
            }`}
          >
            Invisible
          </button>
        </div>

        {visible && (
          <div className="flex flex-col gap-1.5 rounded-lg border border-card-border bg-surface-2/50 p-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-muted">
                Signature graphic <span className="font-normal opacity-75">(optional)</span>
              </span>
              <div className="flex items-center gap-1.5">
                {appearancePreviewUrl && (
                  <button
                    type="button"
                    onClick={onClearGraphic}
                    className="cursor-pointer text-[11px] font-medium text-danger hover:underline"
                  >
                    Remove
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => graphicInputRef.current?.click()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-input-border bg-surface px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-surface-2"
                >
                  <ImagePlus className="h-3 w-3 text-muted" aria-hidden="true" />
                  <span>{appearancePreviewUrl ? 'Replace' : 'Upload'}</span>
                </button>
              </div>
            </div>

            <input
              ref={graphicInputRef}
              type="file"
              accept=".png,.jpg,.jpeg,image/png,image/jpeg"
              aria-label="Upload signature appearance graphic"
              className="sr-only"
              onChange={(e) => {
                handleGraphicFileSelected(e.target.files?.[0] ?? null)
                e.target.value = ''
              }}
            />

            {savedLibrary.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {savedLibrary.slice(0, 3).map((asset) => (
                  <button
                    key={asset.id}
                    type="button"
                    onClick={() => onSelectSavedGraphic(asset)}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                      appearancePreviewUrl === asset.dataUrl
                        ? 'border-accent bg-accent/15 text-accent-text'
                        : 'border-card-border bg-surface text-muted hover:text-foreground'
                    }`}
                  >
                    <span className="max-w-[90px] truncate">{asset.label}</span>
                  </button>
                ))}
              </div>
            )}
            <p className="text-[11px] leading-snug text-muted">
              Drag or resize the box on the page preview to position your stamp.
            </p>
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <div className="flex flex-col gap-0.5">
            <label htmlFor="cert-reason" className="text-xs font-medium text-muted">
              Reason
            </label>
            <input
              id="cert-reason"
              type="text"
              maxLength={MAX_METADATA_CHARS}
              value={reason}
              onChange={(e) => onReasonChange(e.target.value)}
              placeholder="e.g. Approved for execution"
              className="w-full rounded-lg border border-input-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted/60 focus:border-accent focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="flex flex-col gap-0.5 min-w-0">
              <label htmlFor="cert-location" className="text-xs font-medium text-muted">
                Location
              </label>
              <input
                id="cert-location"
                type="text"
                maxLength={MAX_METADATA_CHARS}
                value={location}
                onChange={(e) => onLocationChange(e.target.value)}
                placeholder="San Francisco, CA"
                className="w-full rounded-lg border border-input-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted/60 focus:border-accent focus:outline-none"
              />
            </div>

            <div className="flex flex-col gap-0.5 min-w-0">
              <label htmlFor="cert-contact" className="text-xs font-medium text-muted">
                Contact info
              </label>
              <input
                id="cert-contact"
                type="text"
                maxLength={MAX_METADATA_CHARS}
                value={contactInfo}
                onChange={(e) => onContactInfoChange(e.target.value)}
                placeholder="legal@example.com"
                className="w-full rounded-lg border border-input-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted/60 focus:border-accent focus:outline-none"
              />
            </div>
          </div>
        </div>

        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between py-0.5 text-xs font-medium text-muted transition-colors hover:text-foreground">
            <span>Optional timestamp URL (RFC 3161)</span>
            <ChevronDown
              className="h-4 w-4 transition-transform duration-150 group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <div className="flex flex-col gap-1 pt-1.5">
            <input
              id="cert-tsa-url"
              aria-label="Timestamp server URL (RFC 3161)"
              type="url"
              value={tsaUrl}
              onChange={(e) => onTsaUrlChange(e.target.value)}
              placeholder="https://timestamp.digicert.com"
              className="w-full rounded-lg border border-input-border bg-background px-2.5 py-1.5 font-mono text-[11px] text-foreground placeholder:text-muted/60 focus:border-accent focus:outline-none"
            />
            <p className="text-[11px] text-muted">
              Public HTTPS timestamp servers only (5-second timeout). Adds a trusted signing time.
            </p>
          </div>
        </details>
      </div>
    </div>
  )
}
