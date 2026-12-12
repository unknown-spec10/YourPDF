import { create } from 'zustand'

interface AppState {
  theme: 'light' | 'dark'
  setTheme: (theme: 'light' | 'dark') => void
  toggleTheme: () => void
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
}))
