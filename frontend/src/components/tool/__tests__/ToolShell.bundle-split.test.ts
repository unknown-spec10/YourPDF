import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * Extracts all static ES import specifiers that import runtime values (ignoring `import type`
 * and `import { type Foo }` statements, which TypeScript erases at compile time).
 */
function extractStaticValueImports(source: string): string[] {
  const results: string[] = []
  const importRegex = /^\s*import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/gm
  let match: RegExpExecArray | null
  while ((match = importRegex.exec(source)) !== null) {
    const clause = match[1].trim()
    const specifier = match[2]
    if (clause.startsWith('type ')) continue
    // Check if named-only import where every specifier is type-only (e.g. `import { type Foo }`)
    if (clause.startsWith('{') && clause.endsWith('}')) {
      const inner = clause.slice(1, -1).trim()
      const parts = inner
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
      if (parts.length > 0 && parts.every((part) => part.startsWith('type '))) {
        continue
      }
    }
    results.push(specifier)
  }
  return results
}

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf8')
}

describe('ToolShell bundle-split guardrails', () => {
  it('ToolShell.tsx does not statically import deferred post-action modules or lib/tools', () => {
    const imports = extractStaticValueImports(readSource('src/components/tool/ToolShell.tsx'))
    const forbidden = [
      '@/lib/tools',
      '@/lib/zipUnpack',
      '@/components/tool/BatchWorkspace',
      '@/components/tool/BatchQueuePanel',
      '@/components/tool/BatchParts',
      '@/components/tool/ResultCompletionCard',
      '@/components/tool/ChainBar',
      '@/components/PdfPreviewModal',
      '@/components/pdf/InlinePdfUnlockCard',
      '@/components/compare/ResultCompare',
    ]

    for (const specifier of forbidden) {
      expect(imports, `ToolShell.tsx must not statically import ${specifier}`).not.toContain(
        specifier,
      )
    }
  })

  it('BatchQueuePanel.tsx does not statically import lib/tools', () => {
    const imports = extractStaticValueImports(readSource('src/components/tool/BatchQueuePanel.tsx'))
    expect(imports).not.toContain('@/lib/tools')
  })

  it('useToolHandoffs.ts does not statically import lib/tools', () => {
    const imports = extractStaticValueImports(readSource('src/hooks/useToolHandoffs.ts'))
    expect(imports).not.toContain('@/lib/tools')
  })

  it('chainHandoff.ts does not statically import lib/tools', () => {
    const imports = extractStaticValueImports(readSource('src/lib/chainHandoff.ts'))
    expect(imports).not.toContain('@/lib/tools')
  })

  it('PdfPagePreview.tsx and InlinePdfUnlockCard.tsx do not statically import lib/tools or unneeded routing modules', () => {
    const previewImports = extractStaticValueImports(
      readSource('src/components/pdf/PdfPagePreview.tsx'),
    )
    expect(previewImports).not.toContain('@/lib/tools')
    expect(previewImports).not.toContain('@/components/AppLink')
    expect(previewImports).not.toContain('@/lib/toolRoutes')
    expect(
      extractStaticValueImports(readSource('src/components/pdf/InlinePdfUnlockCard.tsx')),
    ).not.toContain('@/lib/tools')
  })

  it('merge/page.tsx does not statically import InlinePdfUnlockCard or lib/tools', () => {
    const imports = extractStaticValueImports(readSource('src/app/merge/page.tsx'))
    expect(imports).not.toContain('@/components/pdf/InlinePdfUnlockCard')
    expect(imports).not.toContain('@/lib/tools')
  })

  it('workflows/page.tsx does not statically import deferred post-action modules or lib/tools', () => {
    const imports = extractStaticValueImports(readSource('src/app/workflows/page.tsx'))
    const forbidden = [
      '@/lib/tools',
      '@/components/tool/BatchQueuePanel',
      '@/components/tool/WorkflowBatchPanel',
      '@/components/tool/ResultCompletionCard',
      '@/components/PdfPreviewModal',
      '@/components/pdf/InlinePdfUnlockCard',
      '@/components/ocr/OcrLanguagePicker',
    ]

    for (const specifier of forbidden) {
      expect(
        imports,
        `workflows/page.tsx must not statically import ${specifier}`,
      ).not.toContain(specifier)
    }
  })
})
