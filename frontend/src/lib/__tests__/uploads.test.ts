import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  COMPRESS_IMAGE_ACCEPT,
  CONVERT_IMAGE_ACCEPT,
  IMAGE_ACCEPT,
  IMAGES_TO_PDF_ACCEPT,
} from '../uploads'

/**
 * The picker's accept map and the API's allowlist must be the same set.
 *
 * They live in different languages on purpose (react-dropzone needs MIME groups, FastAPI
 * needs an extension tuple), so nothing but this test stops one side from moving: offering a
 * format the API rejects is a guaranteed 400 after a full upload, hiding one it supports is a
 * feature the user cannot reach.
 */
const BACKEND = resolve(process.cwd(), '..', 'backend', 'app')

function read(path: string): string {
  return readFileSync(resolve(BACKEND, path), 'utf8')
}

/** Extensions from a literal tuple like `(".png", ".jpg", ".jpeg")` in the backend source. */
function tupleExtensions(source: string, anchor: string): Set<string> {
  const start = source.indexOf(anchor)
  expect(start, `anchor ${anchor} not found`).toBeGreaterThan(-1)
  const open = source.indexOf('(', start)
  const close = source.indexOf(')', open)
  const literal = source.slice(open, close)
  return new Set([...literal.matchAll(/"(\.[a-z0-9]+)"/g)].map((m) => m[1]))
}

/** Extensions from a list literal like `[".jpg", ".jpeg", ".png", ".webp"]`. */
function listExtensions(source: string, anchor: string): Set<string> {
  const start = source.indexOf(anchor)
  expect(start, `anchor ${anchor} not found`).toBeGreaterThan(-1)
  const open = source.indexOf('[', start)
  const close = source.indexOf(']', open)
  return new Set([...source.slice(open, close).matchAll(/"(\.[a-z0-9]+)"/g)].map((m) => m[1]))
}

function acceptExtensions(accept: Record<string, readonly string[]>): Set<string> {
  return new Set(Object.values(accept).flat())
}

describe('upload accept maps match the backend', () => {
  it('IMAGE_ACCEPT covers the formats validate_image_file allows', () => {
    const allowed = listExtensions(read('validation.py'), 'if ext not in [')
    expect(acceptExtensions(IMAGE_ACCEPT)).toEqual(allowed)
  })

  it('COMPRESS_IMAGE_ACCEPT covers the formats the compress-image route allows', () => {
    const allowed = tupleExtensions(read('routers/image.py'), 'COMPRESS_IMAGE_EXTENSIONS = (')
    expect(acceptExtensions(COMPRESS_IMAGE_ACCEPT)).toEqual(allowed)
  })

  it('CONVERT_IMAGE_ACCEPT covers the formats the convert route allows', () => {
    const allowed = tupleExtensions(read('routers/image.py'), 'CONVERT_IMAGE_EXTENSIONS = (')
    expect(acceptExtensions(CONVERT_IMAGE_ACCEPT)).toEqual(allowed)
  })

  it('IMAGES_TO_PDF_ACCEPT covers the formats the images-to-pdf route allows', () => {
    const allowed = listExtensions(read('routers/pdf.py'), 'valid_exts = [')
    expect(acceptExtensions(IMAGES_TO_PDF_ACCEPT)).toEqual(allowed)
  })
})
