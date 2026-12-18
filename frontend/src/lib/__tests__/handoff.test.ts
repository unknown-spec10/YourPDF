import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearHandoff, stashFile, stashFiles, takeFiles } from '../handoff'

/**
 * Minimal in-memory IndexedDB mock sufficient to test schema v3 upgrades,
 * multi-file `stashFiles`/`takeFiles`, single-file `stashFile` with `takeFiles`,
 * trailing-slash normalization, and 30-minute TTL expiry.
 */
function installMockIndexedDB(initialVersion = 0, initialData: Record<string, unknown> = {}) {
  let currentVersion = initialVersion
  const storeData = new Map<string, unknown>(Object.entries(initialData))
  let storeExists = initialVersion > 0
  const upgradedVersions: number[] = []

  const makeStore = (tx: { oncomplete: (() => void) | null; onerror: (() => void) | null }) => ({
    put(value: unknown, key: string) {
      storeData.set(key, value)
      queueMicrotask(() => tx.oncomplete?.())
      return {}
    },
    get(key: string) {
      const req: { result?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
        onsuccess: null,
        onerror: null,
      }
      queueMicrotask(() => {
        req.result = storeData.get(key)
        req.onsuccess?.()
      })
      return req
    },
    delete(key: string) {
      storeData.delete(key)
      queueMicrotask(() => tx.oncomplete?.())
      return {}
    },
    clear() {
      storeData.clear()
      return {}
    },
    transaction: tx,
  })

  const mockIDB = {
    open(_name: string, version: number) {
      const req: {
        result?: unknown
        transaction?: unknown
        error?: unknown
        onupgradeneeded: (() => void) | null
        onsuccess: (() => void) | null
        onerror: (() => void) | null
      } = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      }

      const db = {
        objectStoreNames: {
          contains: (name: string) => name === 'files' && storeExists,
        },
        createObjectStore: () => {
          storeExists = true
          return makeStore({ oncomplete: null, onerror: null })
        },
        transaction: () => {
          const tx = { oncomplete: null as (() => void) | null, onerror: null as (() => void) | null }
          return {
            objectStore: () => makeStore(tx),
          }
        },
        close: vi.fn(),
      }

      queueMicrotask(() => {
        req.result = db
        if (version > currentVersion) {
          upgradedVersions.push(version)
          const tx = { oncomplete: null as (() => void) | null, onerror: null as (() => void) | null }
          req.transaction = { objectStore: () => makeStore(tx) }
          req.onupgradeneeded?.()
          currentVersion = version
        }
        req.onsuccess?.()
      })

      return req
    },
  }

  vi.stubGlobal('indexedDB', mockIDB)
  return { storeData, upgradedVersions }
}

describe('handoff IndexedDB v3', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('stashes and takes multiple files once with route normalization', async () => {
    installMockIndexedDB()
    const files = [
      new File(['%PDF-1'], 'part-1.pdf', { type: 'application/pdf' }),
      new File(['%PDF-2'], 'part-2.pdf', { type: 'application/pdf' }),
    ]

    await stashFiles('/compress/', files)
    const taken = await takeFiles('/compress')
    expect(taken).toHaveLength(2)
    expect(taken.map((f) => f.name)).toEqual(['part-1.pdf', 'part-2.pdf'])

    // Single-use: second read returns empty
    await expect(takeFiles('/compress')).resolves.toEqual([])
  })

  it('pairs single-file stashFile with takeFiles', async () => {
    installMockIndexedDB()
    const file = new File(['%PDF-1'], 'single.pdf', { type: 'application/pdf' })

    await stashFile('/sign', file)
    const taken = await takeFiles('/sign/')
    expect(taken).toHaveLength(1)
    expect(taken[0]?.name).toBe('single.pdf')
    await expect(takeFiles('/sign')).resolves.toEqual([])
  })

  it('purges stale v2 entries during v2-to-v3 schema migration', async () => {
    const { storeData, upgradedVersions } = installMockIndexedDB(2, {
      '/redact': {
        file: new File(['secret'], 'secret.pdf', { type: 'application/pdf' }),
        createdAt: Date.now(),
      },
    })

    const taken = await takeFiles('/redact')
    expect(upgradedVersions).toEqual([3])
    expect(taken).toEqual([])
    expect(storeData.size).toBe(0)
  })

  it('expires entries older than the 30-minute TTL', async () => {
    installMockIndexedDB()
    const file = new File(['%PDF-1'], 'old.pdf', { type: 'application/pdf' })

    await stashFiles('/protect', [file])
    vi.advanceTimersByTime(30 * 60 * 1000 + 1)

    await expect(takeFiles('/protect')).resolves.toEqual([])
  })

  it('clears a route entry explicitly with clearHandoff', async () => {
    installMockIndexedDB()
    const file = new File(['%PDF-1'], 'doc.pdf', { type: 'application/pdf' })

    await stashFiles('/merge', [file])
    await clearHandoff('/merge/')
    await expect(takeFiles('/merge')).resolves.toEqual([])
  })
})
