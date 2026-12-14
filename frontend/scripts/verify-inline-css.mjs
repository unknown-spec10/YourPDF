import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const BLOCKING_STYLESHEET_LINK_RE =
  /<link\b[^>]*\brel\s*=\s*(?:"[^"]*\bstylesheet\b[^"]*"|'[^']*\bstylesheet\b[^']*'|stylesheet\b)[^>]*>/gi
const INLINE_STYLE_TAG_RE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi

/**
 * Verifies that an exported HTML document inlines its CSS rules in `<style>` tags
 * and emits zero render-blocking `<link rel="stylesheet">` tags.
 *
 * @param {string} html
 * @param {string} [sourceLabel]
 * @returns {{ inlineStyleCount: number, inlineStyleBytes: number }}
 */
export function verifyInlineCssHtml(html, sourceLabel = 'out/index.html') {
  const stylesheetLinks = html.match(BLOCKING_STYLESHEET_LINK_RE) ?? []
  if (stylesheetLinks.length > 0) {
    throw new Error(
      `${sourceLabel} contains ${stylesheetLinks.length} render-blocking stylesheet <link> tag(s): ${stylesheetLinks[0]}`,
    )
  }

  let inlineStyleCount = 0
  let inlineStyleBytes = 0
  for (const match of html.matchAll(INLINE_STYLE_TAG_RE)) {
    const css = match[1]?.trim() ?? ''
    if (css.length > 0 && css.includes('{') && css.includes('}')) {
      inlineStyleCount += 1
      inlineStyleBytes += Buffer.byteLength(css, 'utf8')
    }
  }

  if (inlineStyleCount === 0) {
    throw new Error(
      `${sourceLabel} does not contain any inline <style> tags with CSS rules.`,
    )
  }

  return { inlineStyleCount, inlineStyleBytes }
}

/**
 * Verifies the built static export directory's `index.html`.
 *
 * @param {string} outDir
 * @returns {{ indexPath: string, inlineStyleCount: number, inlineStyleBytes: number }}
 */
export function verifyInlineCssBuild(outDir) {
  const indexPath = join(outDir, 'index.html')
  if (!existsSync(indexPath)) {
    throw new Error(`Expected static export entry document at ${indexPath}`)
  }
  const html = readFileSync(indexPath, 'utf8')
  const stats = verifyInlineCssHtml(html, indexPath)
  return { indexPath, ...stats }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectExecution) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const targetDir = resolve(process.argv[2] ? process.argv[2] : join(root, 'out'))
  const { indexPath, inlineStyleCount, inlineStyleBytes } =
    verifyInlineCssBuild(targetDir)
  console.log(
    `Verified inline CSS in ${indexPath}: ${inlineStyleCount} <style> block(s) (${inlineStyleBytes}B), 0 render-blocking stylesheet links.`,
  )
}
