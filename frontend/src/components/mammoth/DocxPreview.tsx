'use client'

import { useEffect, useState } from 'react'
import DOMPurify from 'dompurify'

/**
 * Client-side Word preview via mammoth.
 *
 * Two pages shipped near-identical copies (~75 lines each, including a 2 KB utility string),
 * so a styling fix had to be made twice. One component, two sources: a local `File` being
 * converted, or the download URL of a `.docx` just produced.
 */

const RICH_TEXT_CLASS =
  'min-w-0 text-sm leading-relaxed text-foreground [&_h1]:mb-2 [&_h1]:text-base [&_h1]:font-bold [&_h2]:mb-2 [&_h2]:text-sm [&_h2]:font-bold [&_h3]:mb-1 [&_h3]:text-sm [&_h3]:font-semibold [&_p]:mb-2 [&_p]:break-words [&_ul]:mb-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:mb-1 [&_table]:mb-2 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[13px] [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold [&_img]:max-w-full [&_img]:rounded-md'

interface DocxPreviewProps {
  /** A local upload, or the object URL of a generated download. */
  source: File | string
  loadingLabel?: string
  unavailableText: string
  caption: string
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
  loadingLabel = 'Rendering Word preview…',
  unavailableText,
  caption,
  className = '',
}: DocxPreviewProps) {
  const [html, setHtml] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [hasError, setHasError] = useState(false)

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
          const mammothModule = await import('mammoth')
          const result = await mammothModule.default.convertToHtml({ arrayBuffer: buffer })
          if (!cancelled) {
            // The document is untrusted input; strip anything script-like before it is
            // injected. DOMPurify keeps <img> (mammoth embeds images as data URIs).
            setHtml(DOMPurify.sanitize(result.value, { USE_PROFILES: { html: true } }))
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
      <div className={`rounded-lg border border-border bg-background p-4 ${className}`} aria-live="polite">
        <div className="flex items-center gap-2 text-xs text-muted">
          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-border border-t-accent" />
          <span>{loadingLabel}</span>
        </div>
        <div className="mt-3 flex flex-col gap-2">
          <div className="h-3 w-11/12 animate-pulse rounded bg-surface-2" />
          <div className="h-3 w-full animate-pulse rounded bg-surface-2" />
          <div className="h-3 w-3/4 animate-pulse rounded bg-surface-2" />
        </div>
      </div>
    )
  }

  if (hasError || !html) {
    return <p className={`text-xs text-muted leading-relaxed ${className}`}>{unavailableText}</p>
  }

  return (
    <div className={`min-w-0 ${className}`}>
      <div className="max-h-[480px] overflow-y-auto rounded-lg border border-border bg-background p-4 text-left">
        <div className={RICH_TEXT_CLASS} dangerouslySetInnerHTML={{ __html: html }} />
      </div>
      <p className="mt-2 text-[11px] text-muted leading-relaxed">{caption}</p>
    </div>
  )
}
