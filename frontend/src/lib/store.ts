import { create } from 'zustand'

export type DirtyWorkspaceReason = 'edits' | 'batch-results' | 'batch-running'

export interface DirtyWorkspace {
  /** Normalized route path of the active dirty workspace (e.g. '/sign', '/workflows'). */
  route: string
  /** Human-readable tool or workspace title (e.g. 'Sign PDF', 'Custom Workflows'). */
  toolTitle: string
  /** Primary reason leaving the workspace would discard work. */
  reason: DirtyWorkspaceReason
  /** Number of finished batch files not yet downloaded. */
  undownloadedBatchCount: number
  /** Optional active file name for richer edit-discard messaging. */
  fileName?: string | null
  /** Optional custom description override for the global leave confirmation dialog. */
  description?: string
}

export interface PendingNavigation {
  /** Destination href (pathname with optional search and hash). */
  href: string
  /** Whether to replace the current history entry instead of pushing. */
  replace?: boolean
  /** Optional scroll behavior forwarded from AppLink. */
  scroll?: boolean
  /** Whether this pending navigation originated from a browser popstate event. */
  fromPopState?: boolean
}

function normalizeStoreRoute(path: string): string {
  if (!path || path === '/') return '/'
  return path.replace(/\/+$/, '') || '/'
}

interface AppState {
  theme: 'light' | 'dark'
  setTheme: (theme: 'light' | 'dark') => void
  toggleTheme: () => void
  dirtyWorkspace: DirtyWorkspace | null
  pendingNavigation: PendingNavigation | null
  setDirtyWorkspace: (workspace: DirtyWorkspace) => void
  clearDirtyWorkspace: (route?: string) => void
  setPendingNavigation: (target: PendingNavigation) => void
  clearPendingNavigation: () => void
}

function initialTheme(): 'light' | 'dark' {
  // Client-side only: reading the saved theme at store creation makes the first
  // hydrating render agree with the pre-paint script's DOM (see layout.tsx), so a
  // saved-light user never sees the dark lockup flash. Server prerender stays dark.
  if (typeof window === 'undefined') return 'dark'
  try {
    return localStorage.getItem('yourpdf-theme') === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

export const useAppStore = create<AppState>((set) => ({
  // Default theme is dark as defined in UX specifications
  theme: initialTheme(),
  setTheme: (theme) => set({ theme }),
  toggleTheme: () =>
    set((state) => {
      const nextTheme = state.theme === 'light' ? 'dark' : 'light'
      if (typeof window !== 'undefined') {
        localStorage.setItem('yourpdf-theme', nextTheme)
        if (nextTheme === 'dark') {
          document.documentElement.classList.add('dark')
        } else {
          document.documentElement.classList.remove('dark')
        }
      }
      return { theme: nextTheme }
    }),
  dirtyWorkspace: null,
  pendingNavigation: null,
  setDirtyWorkspace: (workspace) =>
    set({
      dirtyWorkspace: {
        ...workspace,
        route: normalizeStoreRoute(workspace.route),
      },
    }),
  clearDirtyWorkspace: (route) =>
    set((state) => {
      if (
        route !== undefined &&
        state.dirtyWorkspace &&
        state.dirtyWorkspace.route !== normalizeStoreRoute(route)
      ) {
        return state
      }
      if (!state.dirtyWorkspace && !state.pendingNavigation) {
        return state
      }
      return {
        dirtyWorkspace: null,
        pendingNavigation: null,
      }
    }),
  setPendingNavigation: (target) => set({ pendingNavigation: target }),
  clearPendingNavigation: () => set({ pendingNavigation: null }),
}))
