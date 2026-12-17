'use client'

import { useEffect, useState } from 'react'

/**
 * Client-side Word preview via mammoth.
 *
 * Shared across all four Word tool pages (`docx-to-pdf`, `pdf-to-docx`, `docx-to-images`,
 * and `merge-docx`). Supports a local `File` upload or a generated `.docx` download URL,
 * in either full-size (`default`) or card-sized (`compact`) presentation.
 */

type DocxPreviewVariant = 'default' | 'compact'

const VARIANT_STYLES: Record<
  DocxPreviewVariant,
  {
    loadingBox: string
    loadingRow: string
    spinner: string
    skeletonList: string
    skeletonBar1: string
    skeletonBar2: string
    skeletonBar3: string
    errorText: string
    scrollBox: string
    richText: string
  }
> = {
  default: {
    loadingBox: 'rounded-lg border border-border bg-background p-4',
    loadingRow: 'flex items-center gap-2 text-xs text-muted',
    spinner: 'h-3.5 w-3.5 animate-spin rounded-full border-2 border-border border-t-accent',
    skeletonList: 'mt-3 flex flex-col gap-2',
    skeletonBar1: 'h-3 w-11/12 animate-pulse rounded bg-surface-2',
    skeletonBar2: 'h-3 w-full animate-pulse rounded bg-surface-2',
    skeletonBar3: 'h-3 w-3/4 animate-pulse rounded bg-surface-2',
    errorText: 'text-xs text-muted leading-relaxed',
    scrollBox: 'max-h-[480px] overflow-y-auto rounded-lg border border-border bg-background p-4 text-left',
    richText:
      'min-w-0 text-sm leading-relaxed text-foreground [&_h1]:mb-2 [&_h1]:text-base [&_h1]:font-bold [&_h2]:mb-2 [&_h2]:text-sm [&_h2]:font-bold [&_h3]:mb-1 [&_h3]:text-sm [&_h3]:font-semibold [&_p]:mb-2 [&_p]:break-words [&_ul]:mb-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:mb-1 [&_table]:mb-2 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[13px] [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold [&_img]:max-w-full [&_img]:rounded-md',
  },
  compact: {
    loadingBox: 'rounded-md border border-border bg-surface p-3',
    loadingRow: 'flex items-center gap-2 text-[11px] text-muted',
    spinner: 'h-3 w-3 animate-spin rounded-full border-2 border-border border-t-accent',
    skeletonList: 'mt-2 flex flex-col gap-1.5',
    skeletonBar1: 'h-2.5 w-11/12 animate-pulse rounded bg-surface-2',
    skeletonBar2: 'h-2.5 w-full animate-pulse rounded bg-surface-2',
    skeletonBar3: 'h-2.5 w-2/3 animate-pulse rounded bg-surface-2',
    errorText: 'text-[11px] text-muted leading-relaxed',
    scrollBox: 'max-h-[240px] overflow-y-auto rounded-md border border-border bg-surface p-3',
    richText:
      'min-w-0 text-[13px] leading-relaxed text-foreground [&_h1]:mb-1.5 [&_h1]:text-sm [&_h1]:font-bold [&_h2]:mb-1.5 [&_h2]:text-[13px] [&_h2]:font-bold [&_h3]:mb-1 [&_h3]:text-[13px] [&_h3]:font-semibold [&_p]:mb-1.5 [&_p]:break-words [&_ul]:mb-1.5 [&_ul]:list-disc [&_ul]:pl-4 [&_ol]:mb-1.5 [&_ol]:list-decimal [&_ol]:pl-4 [&_li]:mb-0.5 [&_table]:mb-1.5 [&_table]:w-full [&_table]:border-collapse [&_table]:text-xs [&_td]:border [&_td]:border-border [&_td]:px-1.5 [&_td]:py-0.5 [&_th]:border [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-1.5 [&_th]:py-0.5 [&_th]:text-left [&_th]:font-semibold [&_img]:max-w-full [&_img]:rounded',
  },
}

interface DocxPreviewProps {
  /** A local upload, or the object URL of a generated download. */
  source: File | string
  variant?: DocxPreviewVariant
  loadingLabel?: string
  unavailableText: string
  caption?: string
  className?: string
}

async function readSource(source: File | string): Promise<ArrayBuffer> {
  if (typeof source === 'string') {
    const response = await fetch(source)
    if (!response.ok) throw new Error('Could not read the generated file')
    return response.arrayBuffer()
  }
  return source.arrayBuffer()
}

export default function DocxPreview({
  source,
  variant = 'default',
  loadingLabel = 'Rendering Word preview…',
  unavailableText,
  caption,
  className = '',
}: DocxPreviewProps) {
  const [html, setHtml] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [hasError, setHasError] = useState(false)

  const styles = VARIANT_STYLES[variant]
  const cacheKey =
    typeof source === 'string' ? source : `${source.name}:${source.size}:${source.lastModified}`

  useEffect(() => {
    let cancelled = false
    setIsLoading(true)
    setHasError(false)
    setHtml(null)

    readSource(source)
      .then(async (buffer) => {
        try {
          const [mammothModule, domPurifyModule] = await Promise.all([
            import('mammoth'),
            import('dompurify'),
          ])
          const result = await mammothModule.default.convertToHtml({ arrayBuffer: buffer })
          if (!cancelled) {
            // The document is untrusted input; strip anything script-like before it is
            // injected. DOMPurify keeps <img> (mammoth embeds images as data URIs).
            setHtml(domPurifyModule.default.sanitize(result.value, { USE_PROFILES: { html: true } }))
            setIsLoading(false)
          }
        } catch {
          if (!cancelled) {
            setHasError(true)
            setIsLoading(false)
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHasError(true)
          setIsLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
    // `source` is intentionally keyed by `cacheKey`: a new File identity for the same bytes must
    // not trigger a re-parse, and an object URL is already its own stable key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey])

  if (isLoading) {
    return (
      <div className={[styles.loadingBox, className].filter(Boolean).join(' ')} aria-live="polite">
        <div className={styles.loadingRow}>
          <span className={styles.spinner} />
          <span>{loadingLabel}</span>
        </div>
        <div className={styles.skeletonList}>
          <div className={styles.skeletonBar1} />
          <div className={styles.skeletonBar2} />
          <div className={styles.skeletonBar3} />
        </div>
      </div>
    )
  }

  if (hasError || !html) {
    return <p className={[styles.errorText, className].filter(Boolean).join(' ')}>{unavailableText}</p>
  }

  return (
    <div className={['min-w-0', className].filter(Boolean).join(' ')}>
      <div className={styles.scrollBox}>
        <div className={styles.richText} dangerouslySetInnerHTML={{ __html: html }} />
      </div>
      {caption && <p className="mt-2 text-[11px] text-muted leading-relaxed">{caption}</p>}
    </div>
  )
}
