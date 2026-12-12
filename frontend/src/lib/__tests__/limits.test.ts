import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  MAX_CONTENT_MB,
  MAX_FILE_SIZE_MB,
  MAX_IMAGE_DIMENSION,
  MAX_RENDER_PAGES,
  MAX_SOURCE_PAGES,
  MAX_SPLIT_RANGES,
  MAX_TOTAL_UPLOAD_MB,
  TARGET_KB_MAX,
  TARGET_KB_MIN,
} from '../limits'

/**
 * The browser refuses an oversize upload before sending it (the host rejects >32 MiB before
 * the app can answer 413), so the TS mirror is the only client-side wall. It has no link to
 * the backend: this test is that link.
 */
const BACKEND = resolve(process.cwd(), '..', 'backend', 'app')


function backendConstant(file: string, name: string): number {
  const source = readFileSync(resolve(BACKEND, file), 'utf8')
  const match = source.match(new RegExp(`${name}\\s*(?::\\s*int\\s*)?=\\s*Field\\(\\s*(\\d+)|${name}\\s*=\\s*([\\d_]+)`))
  expect(match, `${name} not found in ${file}`).not.toBeNull()
  return Number((match![1] ?? match![2]).replaceAll('_', ''))
}


describe('frontend limits mirror the backend', () => {
  it('upload and page caps', () => {
    expect(MAX_TOTAL_UPLOAD_MB).toBe(backendConstant('config.py', 'max_total_upload_mb'))
    expect(MAX_FILE_SIZE_MB).toBe(backendConstant('config.py', 'max_file_size_mb'))
    expect(MAX_RENDER_PAGES).toBe(backendConstant('config.py', 'max_render_pages'))
    expect(MAX_SOURCE_PAGES).toBe(backendConstant('config.py', 'max_source_pages'))
  })

  it('image, editor-text and target-size caps', () => {
    expect(MAX_IMAGE_DIMENSION).toBe(backendConstant('limits.py', 'MAX_IMAGE_DIMENSION'))
    expect(MAX_CONTENT_MB).toBe(backendConstant('limits.py', 'WEB_CONTENT_MAX_MB'))
    expect(TARGET_KB_MIN).toBe(backendConstant('limits.py', 'TARGET_KB_MIN'))
    expect(TARGET_KB_MAX).toBe(backendConstant('limits.py', 'TARGET_KB_MAX'))
    expect(MAX_SPLIT_RANGES).toBe(backendConstant('limits.py', 'MAX_SPLIT_RANGES'))
  })
})
