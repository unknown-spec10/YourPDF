import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import nextConfig from '../../../next.config'
import { verifyInlineCssBuild, verifyInlineCssHtml } from '../../../scripts/verify-inline-css.mjs'

const FRONTEND_ROOT = process.cwd()

describe('Next.js experimental inline CSS configuration', () => {
  it('enables experimental.inlineCss while preserving static export settings', () => {
    expect(nextConfig.experimental?.inlineCss).toBe(true)
    expect(nextConfig.output).toBe('export')
    expect(nextConfig.trailingSlash).toBe(true)
    expect(nextConfig.images).toEqual({ unoptimized: true })
  })

  it('wires postbuild verification in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(FRONTEND_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
    }
    expect(pkg.scripts?.postbuild).toContain('verify-inline-css.mjs')
  })

  it('accepts exported HTML with inline <style> rules and no stylesheet <link>', () => {
    const html = [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '<head>',
      '<link rel="icon" href="/brand/yourpdf-favicon-dark.png" />',
      '<style data-precedence="next">body{margin:0;color:#fff}</style>',
      '</head>',
      '<body><h1>YourPDF</h1></body>',
      '</html>',
    ].join('')

    expect(verifyInlineCssHtml(html)).toEqual({
      inlineStyleCount: 1,
      inlineStyleBytes: Buffer.byteLength('body{margin:0;color:#fff}', 'utf8'),
    })
  })

  it('fails if exported HTML emits a render-blocking stylesheet link', () => {
    const htmlWithBlockingLink = [
      '<!DOCTYPE html>',
      '<html lang="en"><head>',
      '<link rel="stylesheet" href="/_next/static/chunks/app.css" />',
      '<style>body{margin:0}</style>',
      '</head><body></body></html>',
    ].join('')

    expect(() => verifyInlineCssHtml(htmlWithBlockingLink)).toThrow(/render-blocking stylesheet/i)

    const htmlWithReorderedAttrs = [
      '<!DOCTYPE html>',
      '<html lang="en"><head>',
      "<link href='/_next/static/chunks/app.css' rel='stylesheet'>",
      '<style>body{margin:0}</style>',
      '</head><body></body></html>',
    ].join('')

    expect(() => verifyInlineCssHtml(htmlWithReorderedAttrs)).toThrow(/render-blocking stylesheet/i)
  })

  it('fails if exported HTML omits inline <style> rules', () => {
    const htmlWithoutStyle = '<!DOCTYPE html><html><head></head><body></body></html>'
    expect(() => verifyInlineCssHtml(htmlWithoutStyle)).toThrow(/inline <style>/i)

    const htmlWithEmptyStyle = '<!DOCTYPE html><html><head><style>   </style></head><body></body></html>'
    expect(() => verifyInlineCssHtml(htmlWithEmptyStyle)).toThrow(/inline <style>/i)
  })

  it('passes against the built out/index.html when present on disk', () => {
    const outDir = join(FRONTEND_ROOT, 'out')
    if (!existsSync(join(outDir, 'index.html'))) {
      return
    }
    const result = verifyInlineCssBuild(outDir)
    expect(result.inlineStyleCount).toBeGreaterThan(0)
    expect(result.inlineStyleBytes).toBeGreaterThan(0)
  })
})
