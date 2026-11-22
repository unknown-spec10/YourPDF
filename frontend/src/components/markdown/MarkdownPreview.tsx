'use client'

import { useMemo } from 'react'
import DOMPurify from 'dompurify'
import { marked } from 'marked'

let hookInstalled = false

/**
 * Strip raw HTML at the Markdown parser stage, then sanitize the generated HTML.
 * `marked` no longer supports the old `mangle`/`headerIds`/`html: false` options; a
 * custom renderer is the supported way to drop raw HTML.
 */
function installImageHook() {
  if (hookInstalled || typeof window === 'undefined') return
  DOMPurify.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName !== 'img') return
    const src = (node as Element).getAttribute('src') ?? ''
    if (!src.startsWith('data:image/')) {
      node.parentNode?.removeChild(node)
    }
  })
  hookInstalled = true
}

export default function MarkdownPreview({ markdown }: { markdown: string }) {
  const html = useMemo(() => {
    installImageHook()
    const renderer = new marked.Renderer()
    renderer.html = () => ''
    const raw = marked.parse(markdown, { renderer, async: false }) as string
    return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } })
  }, [markdown])

  return (
    <div
      data-testid="markdown-preview"
      className="markdown-preview max-w-none text-sm leading-relaxed text-foreground [&_h1]:mt-5 [&_h1]:mb-2 [&_h1]:text-2xl [&_h1]:font-bold [&_h2]:mt-4 [&_h2]:mb-2 [&_h2]:text-xl [&_h2]:font-bold [&_h3]:mt-3 [&_h3]:mb-1.5 [&_h3]:text-base [&_h3]:font-semibold [&_p]:my-2 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_table]:my-3 [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-border [&_th]:bg-surface-2 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-background [&_pre]:p-3 [&_code]:rounded [&_code]:bg-surface-2 [&_code]:px-1 [&_code]:py-0.5 [&_a]:text-accent [&_a]:underline"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
