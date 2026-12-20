import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

/**
 * Keyboard focus indicators must stay visible (2px solid var(--ring), >= 3:1
 * WCAG 1.4.11 contrast in both light and dark themes) on every interactive
 * control. These guards lock down the shared CSS utilities in globals.css,
 * verify the Web-to-PDF regressions stay fixed, and exercise the ESLint
 * `yourpdf/no-ringless-outline-none` rule on both failing and passing cases.
 */

const SRC_DIR = join(process.cwd(), 'src')
const GLOBALS_CSS = join(SRC_DIR, 'app', 'globals.css')
const WEB_TO_PDF = join(SRC_DIR, 'components', 'web-to-pdf', 'WebToPdfWorkspace.tsx')

describe('focus-visible ring tokens and utilities', () => {
  const css = readFileSync(GLOBALS_CSS, 'utf8')

  it('maps --ring to --accent-signal in both themes and exposes --color-ring', () => {
    expect(css).toMatch(/:root\s*\{[\s\S]*?--ring:\s*var\(--accent-signal\);/)
    expect(css).toMatch(/\.dark\s*\{[\s\S]*?--ring:\s*var\(--accent-signal\);/)
    expect(css).toMatch(/@theme inline\s*\{[\s\S]*?--color-ring:\s*var\(--ring\);/)
  })

  it('keeps the global 2px var(--ring) :focus-visible rule and shared utilities', () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--ring\);/)
    expect(css).toMatch(/\.focus-ring\s*\{[^}]*focus-visible:ring-2\s+focus-visible:ring-ring/)
    expect(css).toMatch(
      /\.focus-ring-inset\s*\{[^}]*focus-visible:ring-2\s+focus-visible:ring-inset\s+focus-visible:ring-ring/,
    )
  })

  it('adds forced-colors outline fallbacks because box-shadow rings disappear in high-contrast mode', () => {
    expect(css).toMatch(
      /@media \(forced-colors: active\)\s*\{[\s\S]*?\.focus-ring:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight;[\s\S]*?\.focus-ring-inset:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight;/,
    )
  })

  it('does not suppress keyboard focus in WebToPdfWorkspace', () => {
    const source = readFileSync(WEB_TO_PDF, 'utf8')
    expect(source).not.toContain('focus-visible:outline-none!')
    expect(source).toContain('focus-ring-inset')
  })
})

describe('yourpdf/no-ringless-outline-none ESLint guardrail', () => {
  const eslint = new ESLint({
    cwd: process.cwd(),
  })

  async function lintSnippet(code: string) {
    const results = await eslint.lintText(code, {
      filePath: join(SRC_DIR, 'components', '__focus_guard_probe__.tsx'),
    })
    return results[0].messages.filter((m) => m.ruleId === 'yourpdf/no-ringless-outline-none')
  }

  it('fails on a ringless focus:outline-none input', async () => {
    const messages = await lintSnippet(`
      export function Bad() {
        return <input type="text" className="border border-input-border focus:outline-none focus:border-accent" />
      }
    `)
    expect(messages).toHaveLength(1)
  })

  it('fails on focus-visible:outline-none! on a button', async () => {
    const messages = await lintSnippet(`
      export function BadButton() {
        return <button type="button" className="px-2 focus-visible:outline-none!">Upload</button>
      }
    `)
    expect(messages).toHaveLength(1)
  })

  it('fails when outline-none is paired with a color-only ring class but no ring width', async () => {
    const messages = await lintSnippet(`
      export function ColorOnlyRing() {
        return <input type="text" className="focus:outline-none focus:ring-ring" />
      }
    `)
    expect(messages).toHaveLength(1)
  })

  it('fails when a focus-within wrapper uses a color-only ring without a width', async () => {
    const messages = await lintSnippet(`
      export function ColorOnlyWrapper() {
        return (
          <div className="focus-within:ring-ring">
            <input type="search" className="bg-transparent focus:outline-none" />
          </div>
        )
      }
    `)
    expect(messages).toHaveLength(1)
  })

  it('passes when using the shared focus-ring or focus-ring-inset utility', async () => {
    const messages = await lintSnippet(`
      export function Good() {
        return (
          <>
            <input type="text" className="border focus-ring" />
            <textarea className="bg-background focus-ring-inset" />
          </>
        )
      }
    `)
    expect(messages).toHaveLength(0)
  })

  it('passes when outline-none is paired with a 2px ring or focus-within:ring-2 wrapper', async () => {
    const messages = await lintSnippet(`
      export function GoodPatterns() {
        return (
          <>
            <input type="text" className="focus:outline-none focus:ring-2 focus:ring-ring" />
            <div className="focus-within:ring-2 focus-within:ring-ring">
              <input type="search" className="bg-transparent focus:outline-none" />
            </div>
          </>
        )
      }
    `)
    expect(messages).toHaveLength(0)
  })

  it('allows focus:outline-none on programmatic tabIndex={-1} targets', async () => {
    const messages = await lintSnippet(`
      export function Programmatic() {
        return (
          <>
            <main tabIndex={-1} className="focus:outline-none" />
            <button type="button" tabIndex={-1} className="focus:outline-none">Handle</button>
          </>
        )
      }
    `)
    expect(messages).toHaveLength(0)
  })
})
