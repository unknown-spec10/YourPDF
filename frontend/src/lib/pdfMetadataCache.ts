export interface PdfMetadataRecord {
  pageCount: number | null
  isEncrypted: boolean
}

// Lightweight metadata cache keyed by Blob identity so probed page counts and encryption
// status survive document release without pinning PDFDocumentProxy instances or ArrayBuffer
// bytes. Replacement File instances (e.g. after inline unlock) are distinct Blob objects and
// automatically miss.
const metadataCache = new WeakMap<Blob, PdfMetadataRecord>()

export function getCachedPdfMetadata(blob: Blob): PdfMetadataRecord | undefined {
  return metadataCache.get(blob)
}

export function setCachedPdfMetadata(blob: Blob, record: PdfMetadataRecord): void {
  metadataCache.set(blob, record)
}
