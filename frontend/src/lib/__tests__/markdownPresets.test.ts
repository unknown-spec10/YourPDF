import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  BASE_CSS,
  buildMarkdownPreviewCss,
  PRESET_CSS,
  type MarkdownPreset,
} from '@/lib/markdownPresets'

function normalizeCss(css: string): string {
  return css.replace(/\r\n/g, '\n').trim()
}

function extractBackendCss(): { baseCss: string; presets: Record<MarkdownPreset, string> } {
  const presetsPath = path.resolve(
    process.cwd(),
    '..',
    'backend',
    'app',
    'tasks',
    'pdf',
    'web_to_pdf',
    'presets.py',
  )
  const source = fs.readFileSync(presetsPath, 'utf8')

  const baseMatch = /BASE_CSS\s*=\s*"""([\s\S]*?)"""/.exec(source)
  if (!baseMatch) {
    throw new Error('Could not find BASE_CSS in backend presets.py')
  }

  const presetBlockMatch = /PRESET_CSS\s*=\s*\{([\s\S]*?"""\s*,\s*\n\})/.exec(source)
  if (!presetBlockMatch) {
    throw new Error('Could not find PRESET_CSS in backend presets.py')
  }

  const presets = {} as Record<MarkdownPreset, string>
  for (const name of ['minimal', 'github', 'academic'] as const) {
    const match = new RegExp(`"${name}":\\s*"""([\\s\\S]*?)"""`).exec(presetBlockMatch[1])
    if (!match) {
      throw new Error(`Could not find PRESET_CSS["${name}"] in backend presets.py`)
    }
    presets[name] = match[1]
  }

  return { baseCss: baseMatch[1], presets }
}

describe('markdownPresets parity with backend presets.py', () => {
  it('matches BASE_CSS and PRESET_CSS in backend/app/tasks/pdf/web_to_pdf/presets.py', () => {
    const backend = extractBackendCss()

    expect(normalizeCss(BASE_CSS)).toBe(normalizeCss(backend.baseCss))
    expect(normalizeCss(PRESET_CSS.minimal)).toBe(normalizeCss(backend.presets.minimal))
    expect(normalizeCss(PRESET_CSS.github)).toBe(normalizeCss(backend.presets.github))
    expect(normalizeCss(PRESET_CSS.academic)).toBe(normalizeCss(backend.presets.academic))
  })

  it('produces distinct preview stylesheets with preset rules placed after BASE_CSS', () => {
    const githubCss = buildMarkdownPreviewCss('github')
    const minimalCss = buildMarkdownPreviewCss('minimal')
    const academicCss = buildMarkdownPreviewCss('academic')

    expect(githubCss).not.toBe(minimalCss)
    expect(githubCss).not.toBe(academicCss)
    expect(minimalCss).not.toBe(academicCss)

    // Preset overrides must appear after BASE_CSS so cascade overrides work in browser preview.
    expect(githubCss.indexOf('border-bottom: 1px solid #d0d7de')).toBeGreaterThan(
      githubCss.indexOf('box-sizing: border-box'),
    )
    expect(minimalCss.indexOf('color: #111')).toBeGreaterThan(
      minimalCss.indexOf('color: #1f2328'),
    )
    expect(academicCss.indexOf('text-indent: 1.5em')).toBeGreaterThan(
      academicCss.indexOf('box-sizing: border-box'),
    )
    expect(academicCss).toContain('font-style: italic')
    expect(academicCss).toContain('"Noto Serif"')
  })
})
