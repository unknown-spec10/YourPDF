'use client'

import { useEffect, useRef, useState } from 'react'

/**
 * Object URLs for a changing keyed collection, revoked when an item leaves or on unmount.
 *
 * The single-file `useObjectUrl` covers the common case; pages that preview a list (merge's
 * file blocks, images-to-pdf's thumbnails) hand-rolled the same map and each copy owned its
 * own revoke bookkeeping. Keeping a surviving key's URL is deliberate: recreating it would
 * make every preview in the list reload whenever one unrelated item changed.
 */
export function useObjectUrlMap<T>(
  items: readonly T[],
  keyOf: (item: T, index: number) => string,
): Record<string, string> {
  const [urls, setUrls] = useState<Record<string, string>>({})
  const active = useRef<Record<string, { item: T; url: string }>>({})
  const keyOfRef = useRef(keyOf)
  // Synced in an effect (declared before the map effect, so it runs first in the same
  // commit): writing a ref during render is exactly what the React lint rule forbids.
  useEffect(() => {
    keyOfRef.current = keyOf
  })

  useEffect(() => {
    const nextEntries: Record<string, { item: T; url: string }> = {}
    const nextUrls: Record<string, string> = {}
    const urlsToRevoke: string[] = []

    items.forEach((item, index) => {
      const key = keyOfRef.current(item, index)
      const existing = active.current[key]
      const isReplacedBlob =
        existing !== undefined &&
        existing.item instanceof Blob &&
        item instanceof Blob &&
        existing.item !== item
      if (existing && !isReplacedBlob) {
        nextEntries[key] = existing
        nextUrls[key] = existing.url
      } else {
        if (existing) {
          urlsToRevoke.push(existing.url)
        }
        const created = URL.createObjectURL(item as Blob)
        nextEntries[key] = { item, url: created }
        nextUrls[key] = created
      }
    })

    for (const [key, entry] of Object.entries(active.current)) {
      if (!(key in nextEntries)) {
        urlsToRevoke.push(entry.url)
      }
    }

    let changed = Object.keys(nextEntries).length !== Object.keys(active.current).length
    if (!changed) {
      changed = Object.entries(nextEntries).some(([key, entry]) => active.current[key]?.url !== entry.url)
    }

    urlsToRevoke.forEach((url) => URL.revokeObjectURL(url))
    active.current = nextEntries
    // Callers may pass a freshly derived array every render; only a real change updates
    // state, otherwise this would re-render forever.
    if (changed) setUrls(nextUrls)
  }, [items])

  useEffect(
    () => () => {
      Object.values(active.current).forEach(({ url }) => URL.revokeObjectURL(url))
      active.current = {}
    },
    [],
  )

  return urls
}
