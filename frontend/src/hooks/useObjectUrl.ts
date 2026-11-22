'use client'

import { useEffect, useState } from 'react'

/**
 * An object URL for `file`, revoked when the file changes or the component unmounts.
 *
 * The same five-line effect was written in ~20 tool pages; every copy risks leaking a blob URL
 * when a page forgets the cleanup, which keeps the whole upload in memory.
 */
export function useObjectUrl(file: Blob | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!file) {
      setUrl(null)
      return
    }
    const next = URL.createObjectURL(file)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [file])

  return url
}

export default useObjectUrl
