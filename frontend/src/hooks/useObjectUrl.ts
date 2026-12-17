'use client'

import { useEffect, useState } from 'react'

interface SharedObjectUrlEntry {
  url: string
  refCount: number
}

const blobToUrl = new WeakMap<Blob, SharedObjectUrlEntry>()
const urlToBlob = new Map<string, Blob>()

/** Return the active shared object URL for a Blob, if any `useObjectUrl` subscriber holds one. */
export function getObjectUrlForBlob(blob: Blob): string | undefined {
  return blobToUrl.get(blob)?.url
}

/** Return the Blob backing an active shared object URL, if created via `useObjectUrl`. */
export function getBlobForObjectUrl(url: string): Blob | undefined {
  return urlToBlob.get(url)
}

/**
 * An object URL for `file`, revoked when the last subscriber for that `Blob` releases it.
 *
 * Ref-counting per `Blob` guarantees that `ToolShell` and child previews (`PdfFirstPage`,
 * `usePdfPageCount`, etc.) receive the exact same object URL and share a single PDF.js parse.
 */
export function useObjectUrl(file: Blob | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!file || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      setUrl(null)
      return
    }

    let entry = blobToUrl.get(file)
    if (entry) {
      entry.refCount += 1
    } else {
      const next = URL.createObjectURL(file)
      entry = { url: next, refCount: 1 }
      blobToUrl.set(file, entry)
      urlToBlob.set(next, file)
    }

    const activeEntry = entry
    setUrl(activeEntry.url)

    return () => {
      activeEntry.refCount = Math.max(0, activeEntry.refCount - 1)
      if (activeEntry.refCount === 0) {
        if (blobToUrl.get(file) === activeEntry) {
          blobToUrl.delete(file)
        }
        if (urlToBlob.get(activeEntry.url) === file) {
          urlToBlob.delete(activeEntry.url)
        }
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(activeEntry.url)
        }
      }
    }
  }, [file])

  return url
}
