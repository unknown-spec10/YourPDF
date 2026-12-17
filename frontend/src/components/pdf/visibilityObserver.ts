/**
 * Shared viewport-visibility observer pool for PDF page/thumbnail canvases.
 *
 * One IntersectionObserver is kept per `rootMargin` and shared by every element
 * that uses that margin, so dozens of tiles do not create dozens of observers.
 */

export type VisibilityCallback = (isIntersecting: boolean) => void

interface SharedVisibilityObserver {
  observer: IntersectionObserver
  callbacks: Map<Element, VisibilityCallback>
}

const sharedVisibilityObservers = new Map<string, SharedVisibilityObserver>()

/**
 * Observe an element's viewport intersection through a module-level
 * IntersectionObserver pool keyed by `rootMargin`.
 *
 * With `once`, the element unsubscribes after its first intersection and never
 * reports `false`. Returns an idempotent cleanup function.
 */
export function observeVisibility(
  element: Element,
  rootMargin: string,
  onChange: VisibilityCallback,
  { once = false }: { once?: boolean } = {},
): () => void {
  let entry = sharedVisibilityObservers.get(rootMargin)
  if (!entry) {
    const callbacks = new Map<Element, VisibilityCallback>()
    const observer = new IntersectionObserver(
      (ioEntries) => {
        for (const ioEntry of ioEntries) {
          callbacks.get(ioEntry.target)?.(ioEntry.isIntersecting)
        }
      },
      { rootMargin },
    )
    entry = { observer, callbacks }
    sharedVisibilityObservers.set(rootMargin, entry)
  }

  const pool = entry
  let disposed = false
  const cleanup = () => {
    if (disposed) return
    disposed = true
    pool.callbacks.delete(element)
    pool.observer.unobserve?.(element)
    if (pool.callbacks.size === 0) {
      pool.observer.disconnect()
      if (sharedVisibilityObservers.get(rootMargin) === pool) {
        sharedVisibilityObservers.delete(rootMargin)
      }
    }
  }

  pool.callbacks.set(element, (isIntersecting) => {
    if (once) {
      if (isIntersecting) {
        onChange(true)
        cleanup()
      }
    } else {
      onChange(isIntersecting)
    }
  })
  pool.observer.observe(element)

  return cleanup
}
