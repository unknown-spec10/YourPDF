import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * PDF previews must be canvases, not embedded documents.
 *
 * The preview panes used to point an `<iframe>` at the uploaded blob and let the browser's PDF
 * plugin draw it. That plugin does not exist on mobile: Chrome/Android and Firefox/Android
 * replace the frame with a download card showing the blob URL's UUID and an "Open" button, so
 * every preview was blank on a phone (the 2026-12 report that started this). PDF.js draws the
 * page itself, so the same picture appears everywhere.
 *
 * These assertions are the machine version of that rule: a tool page that reintroduces an
 * embedded PDF fails here before it ships.
 */
const SRC_DIR = join(process.cwd(), 'src')
const APP_DIR = join(SRC_DIR, 'app')
const PDF_COMPONENTS_DIR = join(SRC_DIR, 'components', 'pdf')

function read(path: string): string {
  return readFileSync(path, 'utf8')
}

function toolPages(): { name: string; source: string }[] {
  return readdirSync(APP_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: join(APP_DIR, entry.name, 'page.tsx') }))
    .flatMap(({ name, path }) => {
      try {
        return [{ name, source: read(path) }]
      } catch {
        return []
      }
    })
}

function pdfComponents(): { name: string; source: string }[] {
  return readdirSync(PDF_COMPONENTS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tsx'))
    .map((entry) => ({ name: entry.name, source: read(join(PDF_COMPONENTS_DIR, entry.name)) }))
}

describe('PDF previews', () => {
  it('never embeds a PDF in a tool page', () => {
    const offenders = toolPages()
      .filter(({ source }) => source.includes('<iframe'))
      .map(({ name }) => name)

    expect(offenders).toEqual([])
  })

  it('never embeds a PDF in a shared PDF component', () => {
    const offenders = pdfComponents()
      .filter(({ source }) => source.includes('<iframe'))
      .map(({ name }) => name)

    expect(offenders).toEqual([])
  })

  it('draws the first page through the shared canvas preview', () => {
    const source = read(join(PDF_COMPONENTS_DIR, 'PdfFirstPage.tsx'))

    expect(source).toContain("import PdfPagePreview from './PdfPagePreview'")
    expect(source).toContain('<PdfPagePreview')
  })

  it('renders a canvas instead of an embedded viewer', () => {
    const source = read(join(PDF_COMPONENTS_DIR, 'PdfPagePreview.tsx'))

    expect(source).toContain('usePdfDocument')
    expect(source).toContain('<canvas')
    // No iframe check here: the directory scan above already covers every PDF component.
  })

  it('lets the loader open object URLs as well as files', () => {
    const source = read(join(PDF_COMPONENTS_DIR, 'usePdfDocument.ts'))

    expect(source).toContain('getDocument({ url: source })')
    expect(source).toContain('getDocument({ data })')
  })
})
