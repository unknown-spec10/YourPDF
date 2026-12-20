export const PDF_ENCRYPTION_PROBE_SLICE_BYTES = 64 * 1024

export type PdfSliceProbeOutcome = 'unencrypted' | 'needs-fallback'

const PDF_HEADER_SCAN_LIMIT = 1024
// Bounded-slice heuristic: /Encrypt must appear complete inside an inspected slice; standard
// trailers keep the reference near the end, and ambiguous structure falls back to PDF.js.
const ENCRYPT_TOKEN_RE = /\/Encrypt(?=[\s()<>\[\]{}\/%]|$)/
const STARTXREF_TOKEN_RE = /\bstartxref\b/
const TRAILER_TOKEN_RE = /\btrailer\b/
const XREF_STREAM_TYPE_RE = /\/Type\s*\/XRef(?=[\s()<>\[\]{}\/%]|$)/

const latin1Decoder =
  typeof TextDecoder !== 'undefined' ? new TextDecoder('latin1') : null

function decodeLatin1(bytes: Uint8Array): string {
  if (latin1Decoder) {
    return latin1Decoder.decode(bytes)
  }
  let out = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return out
}

async function readSliceAsLatin1(file: File, start: number, end: number): Promise<string> {
  const slice = file.slice(start, end)
  const buffer = await slice.arrayBuffer()
  return decodeLatin1(new Uint8Array(buffer))
}

function hasValidPdfHeader(headText: string): boolean {
  const prefix = headText.slice(0, PDF_HEADER_SCAN_LIMIT)
  return prefix.includes('%PDF-')
}

function hasTrailerOrXrefStructure(tailText: string): boolean {
  if (!STARTXREF_TOKEN_RE.test(tailText)) {
    return false
  }
  return TRAILER_TOKEN_RE.test(tailText) || XREF_STREAM_TYPE_RE.test(tailText)
}

/**
 * Inspects bounded head and tail byte slices (at most 64 KiB each) of a PDF `File`
 * to detect `/Encrypt` markers and confirm PDF header + trailer/cross-reference
 * structure without reading the entire file or loading `pdfjs-dist`.
 *
 * Returns `'unencrypted'` only when the file has a valid `%PDF-` header, confirmed
 * trailer or `/Type /XRef` + `startxref` structure, and no `/Encrypt` token.
 * Otherwise returns `'needs-fallback'` so `pdfjs-dist` (`PasswordException`) remains
 * the authoritative check for user passwords and malformed/unusual PDFs.
 */
export async function probePdfEncryptionSlice(file: File): Promise<PdfSliceProbeOutcome> {
  try {
    if (file.size <= 0 || typeof file.slice !== 'function') {
      return 'needs-fallback'
    }

    const headEnd = Math.min(file.size, PDF_ENCRYPTION_PROBE_SLICE_BYTES)
    const headText = await readSliceAsLatin1(file, 0, headEnd)

    if (!hasValidPdfHeader(headText)) {
      return 'needs-fallback'
    }
    if (ENCRYPT_TOKEN_RE.test(headText)) {
      return 'needs-fallback'
    }

    if (file.size <= PDF_ENCRYPTION_PROBE_SLICE_BYTES) {
      return hasTrailerOrXrefStructure(headText) ? 'unencrypted' : 'needs-fallback'
    }

    const tailStart = Math.max(0, file.size - PDF_ENCRYPTION_PROBE_SLICE_BYTES)
    const tailText = await readSliceAsLatin1(file, tailStart, file.size)

    if (ENCRYPT_TOKEN_RE.test(tailText)) {
      return 'needs-fallback'
    }

    return hasTrailerOrXrefStructure(tailText) ? 'unencrypted' : 'needs-fallback'
  } catch {
    return 'needs-fallback'
  }
}
