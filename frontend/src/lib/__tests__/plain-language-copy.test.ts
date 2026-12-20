import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * Plain-language copy guardrails across all tool pages and backend notices.
 *
 * Prevents regressions that reintroduce internal engine names, PDF spec jargon,
 * raw SNAKE_CASE warning output, mobile-broken directional text, or single-file
 * hints on batch-enabled tools.
 */
// Works whether vitest was launched from frontend/ or the repository root.
const FRONTEND_ROOT = existsSync(resolve(process.cwd(), 'src', 'app'))
  ? process.cwd()
  : resolve(process.cwd(), 'frontend')
const APP_DIR = resolve(FRONTEND_ROOT, 'src', 'app')
const COMPONENTS_DIR = resolve(FRONTEND_ROOT, 'src', 'components')
const WORKFLOWS_LIB = resolve(FRONTEND_ROOT, 'src', 'lib', 'workflows.ts')
const DOMAIN_COPY_LIBS = [
  'metadata.ts',
  'pageNumbers.ts',
  'protect.ts',
  'watermark.ts',
].map((file) => resolve(FRONTEND_ROOT, 'src', 'lib', file))
const BACKEND_NOTICES = resolve(FRONTEND_ROOT, '..', 'backend', 'app', 'notices.py')

function toolPageFiles(): string[] {
  return readdirSync(APP_DIR, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || entry.name.startsWith('__')) return []
    const pagePath = resolve(APP_DIR, entry.name, 'page.tsx')
    return existsSync(pagePath) ? [pagePath] : []
  })
}

function componentFiles(dir: string = COMPONENTS_DIR): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') return []
      return componentFiles(fullPath)
    }
    if (!entry.isFile()) return []
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return []
    return [fullPath]
  })
}

function uiCopyFiles(): Array<{ path: string; rel: string }> {
  return [
    ...toolPageFiles().map((file) => ({
      path: file,
      rel: file.replace(`${APP_DIR}/`, ''),
    })),
    ...componentFiles().map((file) => ({
      path: file,
      rel: relative(FRONTEND_ROOT, file).replaceAll('\\', '/'),
    })),
    { path: WORKFLOWS_LIB, rel: 'lib/workflows.ts' },
    ...DOMAIN_COPY_LIBS.map((file) => ({
      path: file,
      rel: relative(FRONTEND_ROOT, file).replaceAll('\\', '/'),
    })),
  ]
}

function stripTsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function extractPythonMessageDict(source: string): string {
  const match = source.match(/_MESSAGES[\s\S]*?=\s*\{([\s\S]*?)\n\}/)
  return match ? match[1] : source
}

const BANNED_TERMS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'Ghostscript', pattern: /\bghostscript\b/i },
  { label: 'xref', pattern: /\bxref\b/i },
  { label: 'AcroForm', pattern: /\bacroform\b/i },
  { label: 'Vector flatten', pattern: /\bvector flatten\b/i },
  { label: 'Rasterizing', pattern: /\brasteriz(?:e|ing|ed)\b/i },
  { label: 'deduplicated', pattern: /\bdeduplicated\b/i },
  { label: 'XMP stream / XMP metadata stream', pattern: /\bxmp\s+(?:metadata\s+)?stream/i },
  { label: 'Info dictionary', pattern: /\binfo dictionary\b/i },
  { label: 'PDF delimiter', pattern: /\bpdf delimiter/i },
  { label: 'byte stream', pattern: /\bbyte stream\b/i },
  { label: 'stream re-encoding', pattern: /\b(?:re-encod(?:e|ed|ing)\s+streams?|streams?\s+(?:were\s+)?re-encoded)\b/i },
  { label: 'synchronous request', pattern: /\bsynchronous request\b/i },
  { label: 'one request per file', pattern: /\bone request per file\b/i },
  { label: 'Concurrency:', pattern: /\b(?:Concurrency:|concurrency:\s*(?:\{|\d))/ },
  { label: 'CropBox', pattern: /\bcropbox\b/i },
  { label: 'MediaBox', pattern: /\bmediabox\b/i },
  { label: 'bitmask', pattern: /\bbitmask\b/i },
  { label: 'gswin64c', pattern: /\bgswin64c\b/i },
  { label: 'gswin32c', pattern: /\bgswin32c\b/i },
  {
    label: 'permissions_flag',
    pattern: /\b(?:protect\.)?permissions_flag\s+(?:must|is|cannot|should|contains|requires)\b/i,
  },
  {
    label: 'ocr_mode',
    pattern: /\b(?:ocr\.)?ocr_mode\s+(?:must|is|cannot|should|contains|requires)\b/i,
  },
  {
    label: 'output_format',
    pattern: /\b(?:ocr\.)?output_format\s+(?:must|is|cannot|should|contains|requires)\b/i,
  },
]

const BANNED_UI_DIRECTIONAL: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'on the left', pattern: /\bon the left\b/i },
]

describe('plain-language copy guardrails', () => {
  it('tool pages and workflow option constants contain no banned internal engineering terms or directional mobile copy', () => {
    const files = uiCopyFiles()
    expect(files.length).toBeGreaterThan(1)
    expect(files.some((entry) => entry.rel === 'lib/workflows.ts')).toBe(true)
    expect(files.some((entry) => entry.rel === 'src/components/tool/ToolShell.tsx')).toBe(true)
    expect(files.some((entry) => entry.rel === 'src/components/web-to-pdf/WebToPdfWorkspace.tsx')).toBe(true)
    for (const name of ['metadata.ts', 'pageNumbers.ts', 'protect.ts', 'watermark.ts']) {
      expect(files.some((entry) => entry.rel.endsWith(`/lib/${name}`))).toBe(true)
    }

    const violations: string[] = []
    for (const { path, rel } of files) {
      const code = stripTsComments(readFileSync(path, 'utf8'))
      for (const { label, pattern } of [...BANNED_TERMS, ...BANNED_UI_DIRECTIONAL]) {
        if (pattern.test(code)) {
          violations.push(`${rel}: contains banned term "${label}"`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('backend/app/notices.py user-facing messages contain no banned internal engineering terms', () => {
    const noticesSource = readFileSync(BACKEND_NOTICES, 'utf8')
    const messageBlock = extractPythonMessageDict(noticesSource)
    const violations: string[] = []
    for (const { label, pattern } of BANNED_TERMS) {
      if (pattern.test(messageBlock)) {
        violations.push(`backend/app/notices.py: contains banned term "${label}"`)
      }
    }
    expect(violations).toEqual([])
  })

  it('tool pages never render raw warnings.join(...) output', () => {
    const violations: string[] = []
    for (const file of toolPageFiles()) {
      const code = stripTsComments(readFileSync(file, 'utf8'))
      if (/warnings\.join\s*\(/.test(code)) {
        violations.push(file.replace(`${APP_DIR}/`, ''))
      }
    }
    expect(violations).toEqual([])
  })

  it('batch-enabled tool pages do not contradict supportsBatch with single-file dropzone hints', () => {
    const violations: string[] = []
    for (const file of toolPageFiles()) {
      const code = stripTsComments(readFileSync(file, 'utf8'))
      if (!/\bsupportsBatch\b/.test(code)) continue
      const hintMatch = code.match(/dropzoneHint\s*=\s*(?:"([^"]*)"|'([^']*)')/)
      const hint = hintMatch?.[1] ?? hintMatch?.[2] ?? ''
      if (/\bsingle\s+\.?\w+\s+file\b/i.test(hint)) {
        violations.push(`${file.replace(`${APP_DIR}/`, '')}: dropzoneHint "${hint}"`)
      }
    }
    expect(violations).toEqual([])
  })
})
