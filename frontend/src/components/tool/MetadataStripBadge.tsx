import { Shield, ShieldCheck } from 'lucide-react'

export interface MetadataStripBadgeProps {
  /** Parsed value of `X-Metadata-Stripped`; renders nothing when null or undefined. */
  metadataStripped: boolean | null | undefined
  /** Whether metadata was present in the source; false hides the badge when nothing was stripped. */
  metadataPresent?: boolean | null
  /** Hide when metadata stripping does not apply (for example, SVG conversions). */
  hidden?: boolean
  className?: string
}

/**
 * Compact status pill confirming whether image metadata (EXIF, GPS, camera tags) was
 * stripped or preserved. Renders as phrasing content (`<span>`) so it can sit cleanly
 * inside `ResultCompletionCard`'s `<p>` completion body without DOM nesting warnings.
 */
export default function MetadataStripBadge({
  metadataStripped,
  metadataPresent = null,
  hidden = false,
  className = '',
}: MetadataStripBadgeProps) {
  if (hidden || metadataStripped === null || metadataStripped === undefined) {
    return null
  }
  if (!metadataStripped && metadataPresent === false) {
    return null
  }

  const palette = metadataStripped
    ? 'border-success/30 bg-success-subtle text-success'
    : 'border-border bg-surface-2 text-muted'
  const Icon = metadataStripped ? ShieldCheck : Shield
  const label = metadataStripped ? 'Metadata stripped' : 'Metadata preserved'

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${palette} ${className}`.trim()}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </span>
  )
}
