import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * The --accent-text token is contrast-calibrated for WCAG 2.2 SC 1.4.3 (>= 4.5:1)
 * whenever accent-colored text or icons sit on plain or tinted surfaces (0%–20%
 * accent tints or --accent-subtle) in both light and dark themes. Meanwhile,
 * --accent remains calibrated for solid primary buttons, borders, and focus rings.
 */

const SRC_DIR = join(process.cwd(), 'src')
const GLOBALS_CSS = join(SRC_DIR, 'app', 'globals.css')

type RGB = [number, number, number]

function parseHex(hex: string): RGB {
  const clean = hex.trim().replace(/^#/, '')
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid hex color: ${hex}`)
  }
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ]
}

function compositeOver(fg: RGB, alpha: number, bg: RGB): RGB {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ]
}

function relativeLuminance([r, g, b]: RGB): number {
  const linearize = (channel: number) => {
    const srgb = channel / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
}

function contrastRatio(a: RGB, b: RGB): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function extractBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`))
  if (!match) throw new Error(`Could not find CSS block for ${selector}`)
  return match[1]
}

function extractHexVar(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`))
  if (!match) throw new Error(`Could not find ${name} hex token`)
  return match[1]
}

function extractSubtlePct(block: string): number {
  const match = block.match(/--accent-subtle:\s*color-mix\(in srgb,\s*var\(--accent-signal\)\s*(\d+(?:\.\d+)?)%/)
  if (!match) throw new Error('Could not find --accent-subtle percentage')
  return parseFloat(match[1]) / 100
}

function collectTsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return collectTsxFiles(full)
    return entry.name.endsWith('.tsx') ? [full] : []
  })
}

const TINTED_BG_RE = /\bbg-accent(?:\/(?:10|15|20)|-subtle)\b/
const RAW_TEXT_ACCENT_RE = /(?:^|[\s'"`:-])(?:hover:)?text-accent(?:\/\d+)?(?![-\w])/

describe('accent-text semantic token', () => {
  const css = readFileSync(GLOBALS_CSS, 'utf8')
  const lightBlock = extractBlock(css, ':root')
  const darkBlock = extractBlock(css, '.dark')
  const themeBlock = extractBlock(css, '@theme inline')

  it('defines calibrated light and dark --accent-text values without altering solid --accent', () => {
    expect(extractHexVar(lightBlock, '--accent-text').toLowerCase()).toBe('#8a3b1a')
    expect(extractHexVar(darkBlock, '--accent-text').toLowerCase()).toBe('#f2a17b')
    expect(extractHexVar(lightBlock, '--accent').toLowerCase()).toBe('#9f4520')
    expect(extractHexVar(darkBlock, '--accent').toLowerCase()).toBe('#e07a4f')
    expect(extractHexVar(darkBlock, '--accent-foreground').toLowerCase()).toBe('#161614')
  })

  it('maps --accent-text into @theme inline for Tailwind utilities', () => {
    expect(themeBlock).toContain('--color-accent-text: var(--accent-text)')
  })

  for (const [themeName, block] of [
    ['light', lightBlock],
    ['dark', darkBlock],
  ] as const) {
    it(`meets WCAG 2.2 AA (>= 4.5:1) across all 15 ${themeName}-mode surface and tint combinations`, () => {
      const accentText = parseHex(extractHexVar(block, '--accent-text'))
      const accent = parseHex(extractHexVar(block, '--accent'))
      const accentSignal = parseHex(extractHexVar(block, '--accent-signal'))
      const subtleAlpha = extractSubtlePct(block)

      const surfaces = [
        ['--background', parseHex(extractHexVar(block, '--background'))],
        ['--surface', parseHex(extractHexVar(block, '--surface'))],
        ['--surface-2', parseHex(extractHexVar(block, '--surface-2'))],
      ] as const

      const tints = [
        ['0%', accent, 0],
        ['10% --accent', accent, 0.1],
        [`--accent-subtle (${Math.round(subtleAlpha * 100)}%)`, accentSignal, subtleAlpha],
        ['15% --accent', accent, 0.15],
        ['20% --accent', accent, 0.2],
      ] as const

      for (const [surfaceName, surfaceRgb] of surfaces) {
        for (const [tintName, tintRgb, alpha] of tints) {
          const effectiveBg = alpha === 0 ? surfaceRgb : compositeOver(tintRgb, alpha, surfaceRgb)
          const ratio = contrastRatio(accentText, effectiveBg)
          expect(
            ratio,
            `${themeName} --accent-text over ${surfaceName} + ${tintName} measured ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5)
        }
      }
    })
  }

  it('forbids pairing raw text-accent with tinted accent backgrounds in .tsx files', () => {
    const offenders: string[] = []
    for (const file of collectTsxFiles(SRC_DIR)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      // A tinted background inherits to descendants: track it by indentation so a
      // raw text-accent on a nested child (e.g. the ✕ inside a tinted chip) is
      // caught even when the bg class sits on an ancestor line. Dedent clears it.
      let tintIndent: number | null = null
      lines.forEach((line, index) => {
        const indent = line.match(/^\s*/)?.[0].length ?? 0
        if (TINTED_BG_RE.test(line)) {
          tintIndent = indent
        } else if (tintIndent !== null && line.trim() !== '' && indent <= tintIndent) {
          tintIndent = null
        }
        if (tintIndent !== null && RAW_TEXT_ACCENT_RE.test(line)) {
          offenders.push(`${file.slice(SRC_DIR.length + 1)}:${index + 1}`)
        }
      })
    }
    expect(offenders).toEqual([])
  })
})
