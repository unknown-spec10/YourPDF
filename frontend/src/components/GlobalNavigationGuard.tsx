'use client'

import { useCallback, useEffect, useMemo, useRef } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import ConfirmDialog from '@/components/tool/ConfirmDialog'
import { shouldGuardNavigation } from '@/lib/navigationGuard'
import { useAppStore, type DirtyWorkspace } from '@/lib/store'

interface NavigationPromptCopy {
  title: string
  description: string
  confirmLabel: string
  cancelLabel: string
}

function buildNavigationPromptCopy(workspace: DirtyWorkspace): NavigationPromptCopy {
  const { toolTitle, reason, undownloadedBatchCount, fileName, description } = workspace

  if (reason === 'batch-results' && undownloadedBatchCount > 0) {
    const noun = undownloadedBatchCount === 1 ? 'file has' : 'files have'
    const pronoun = undownloadedBatchCount === 1 ? 'it' : 'them'
    return {
      title: `Leave ${toolTitle} and discard undownloaded results?`,
      description:
        description ??
        `${undownloadedBatchCount} finished ${noun} not been downloaded yet in ${toolTitle}. Leaving now will discard ${pronoun} and cannot be undone.`,
      confirmLabel: 'Leave and discard',
      cancelLabel: 'Keep results',
    }
  }

  if (reason === 'batch-running') {
    return {
      title: `Leave ${toolTitle} and stop processing?`,
      description:
        description ??
        `Files are still processing in ${toolTitle}. Leaving now will cancel remaining files and discard any undownloaded results.`,
      confirmLabel: 'Leave and discard',
      cancelLabel: 'Keep processing',
    }
  }

  return {
    title: `Leave ${toolTitle} and discard unsaved edits?`,
    description:
      description ??
      (fileName
        ? `You have unsaved changes on ${fileName}. Leaving now will discard your edits and cannot be undone.`
        : `You have unsaved changes in ${toolTitle}. Leaving now will discard your edits and cannot be undone.`),
    confirmLabel: 'Leave and discard',
    cancelLabel: 'Keep editing',
  }
}

/**
 * Single root-level confirmation dialog for guarded in-app route transitions.
 *
 * Mounted once in `RootLayout` so all interactive and batch workspaces share one
 * `ConfirmDialog` instance without duplicating modal markup.
 */
export default function GlobalNavigationGuard() {
  const router = useRouter()
  const pathname = usePathname()
  const dirtyWorkspace = useAppStore((state) => state.dirtyWorkspace)
  const pendingNavigation = useAppStore((state) => state.pendingNavigation)
  const clearDirtyWorkspace = useAppStore((state) => state.clearDirtyWorkspace)
  const clearPendingNavigation = useAppStore((state) => state.clearPendingNavigation)

  // Clear any stale pending prompt if the route changed externally.
  const prevPathnameRef = useRef(pathname)
  useEffect(() => {
    if (prevPathnameRef.current !== pathname) {
      prevPathnameRef.current = pathname
      clearPendingNavigation()
    }
  }, [pathname, clearPendingNavigation])

  // Snapshot the current history entry so a guarded Back/Forward can be reverted
  // without letting Next's router leave the dirty workspace.
  const lastHistoryRef = useRef<{ href: string; state: unknown } | null>(null)
  useEffect(() => {
    if (typeof window === 'undefined') return
    lastHistoryRef.current = { href: window.location.href, state: window.history.state }
  }, [pathname, dirtyWorkspace])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPopState = (event: PopStateEvent) => {
      const { dirtyWorkspace: activeDirty, setPendingNavigation } = useAppStore.getState()
      if (!activeDirty) return

      const targetHref = `${window.location.pathname}${window.location.search}${window.location.hash}`
      if (!shouldGuardNavigation(targetHref, activeDirty)) {
        // Let same-route or clean navigation proceed and refresh the snapshot.
        lastHistoryRef.current = { href: window.location.href, state: window.history.state }
        return
      }

      // Stop Next's popstate listener (registered in the bubble phase) so the route
      // component stays mounted, restore the previous history entry, and ask first.
      event.stopImmediatePropagation()
      const previous = lastHistoryRef.current
      const restoreHref =
        previous?.href ?? `${window.location.origin}${activeDirty.route}`
      const restoreState = previous?.state ?? window.history.state
      window.history.pushState(restoreState, '', restoreHref)
      setPendingNavigation({ href: targetHref, fromPopState: true })
    }
    window.addEventListener('popstate', onPopState, true)
    return () => window.removeEventListener('popstate', onPopState, true)
  }, [])

  const open = Boolean(dirtyWorkspace && pendingNavigation)

  const copy = useMemo<NavigationPromptCopy>(
    () =>
      dirtyWorkspace
        ? buildNavigationPromptCopy(dirtyWorkspace)
        : {
            title: '',
            description: '',
            confirmLabel: 'Leave and discard',
            cancelLabel: 'Keep editing',
          },
    [dirtyWorkspace],
  )

  const handleConfirm = useCallback(() => {
    const target = useAppStore.getState().pendingNavigation
    clearDirtyWorkspace()
    if (!target) return

    if (target.fromPopState) {
      window.history.go(-1)
      return
    }

    const navOptions = target.scroll !== undefined ? { scroll: target.scroll } : undefined
    if (target.replace) {
      router.replace(target.href, navOptions)
    } else {
      router.push(target.href, navOptions)
    }
  }, [clearDirtyWorkspace, router])

  const handleCancel = useCallback(() => {
    clearPendingNavigation()
  }, [clearPendingNavigation])

  return (
    <ConfirmDialog
      open={open}
      title={copy.title}
      description={copy.description}
      confirmLabel={copy.confirmLabel}
      cancelLabel={copy.cancelLabel}
      tone="danger"
      onConfirm={handleConfirm}
      onCancel={handleCancel}
    />
  )
}
